use base64::prelude::*;
use serde_json::json;
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use crate::ffmpeg_ops::looks_like_real_media;
use crate::proc::run_capture_streaming_timeout;
use crate::protocol::MessageSender;
use crate::tools::{
    create_no_window_cmd, detect, output_dir, sanitize_filename, truncate_bytes_suffix,
};

/// Tope de bytes por sesión de grabación (vídeo+audio): 4 GB.
pub const REC_SESSION_MAX_BYTES: u64 = 4 * 1024 * 1024 * 1024;
/// Plazo de último recurso del ensamblado final con ffmpeg.
const FINISH_TIMEOUT: Duration = Duration::from_secs(3600);
/// Antigüedad (24 h) para barrer directorios `operant-rec-*` huérfanos al arrancar.
const STALE_REC_AGE: Duration = Duration::from_secs(24 * 3600);

pub struct RecSession {
    /// El TempDir vive DENTRO de la sesión: mientras exista una sesión, su
    /// directorio existe; al soltar la última referencia, se borra solo.
    /// (Antes se hacía `mem::forget` del TempDir y nadie limpiaba nunca.)
    /// El campo no se lee directamente: su trabajo es existir.
    #[allow(dead_code)]
    pub dir: tempfile::TempDir,
    pub video_path: PathBuf,
    pub audio_path: PathBuf,
    /// Bytes escritos en la sesión (tope `REC_SESSION_MAX_BYTES`).
    bytes: AtomicU64,
    /// Serializa la escritura de chunks de ESTA sesión (el lock del mapa de
    /// sesiones nunca se mantiene durante decode+write).
    write_lock: Mutex<()>,
}

#[derive(Clone)]
pub struct RecorderManager {
    sessions: Arc<Mutex<HashMap<String, Arc<RecSession>>>>,
}

impl RecorderManager {
    pub fn new() -> Self {
        sweep_stale_rec_dirs();
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    fn lock_sessions(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<RecSession>>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn begin(&self, sender: &MessageSender) {
        loop {
            // 128 bits de entropía (dos u64), en hex de 32 caracteres.
            let session_id = format!("{:016x}{:016x}", fastrand::u64(..), fastrand::u64(..));

            if self.lock_sessions().contains_key(&session_id) {
                continue; // colisión: regenerar
            }

            let temp_dir = match tempfile::Builder::new().prefix("operant-rec-").tempdir() {
                Ok(td) => td,
                Err(e) => {
                    let _ = sender.send(&json!({
                        "type": "rec-error",
                        "session": session_id,
                        "message": format!("Error creando carpeta temporal: {}", e)
                    }));
                    return;
                }
            };

            let video_path = temp_dir.path().join("video.bin");
            let audio_path = temp_dir.path().join("audio.bin");
            let _ = fs::File::create(&video_path);
            let _ = fs::File::create(&audio_path);

            let sess = Arc::new(RecSession {
                dir: temp_dir,
                video_path,
                audio_path,
                bytes: AtomicU64::new(0),
                write_lock: Mutex::new(()),
            });

            let mut map = self.lock_sessions();
            if map.contains_key(&session_id) {
                continue; // otra generación ganó la carrera; `sess` se limpia al caer
            }
            map.insert(session_id.clone(), sess);
            drop(map);

            let _ = sender.send(&json!({
                "type": "rec-beginned",
                "session": session_id
            }));
            return;
        }
    }

    pub fn append(&self, session_id: &str, track: &str, data: &str, sender: &MessageSender) {
        // Se clona el Arc de la sesión y se suelta el lock del mapa ANTES de
        // decodificar y escribir: el mapa no se bloquea durante el I/O.
        let sess = {
            let map = self.lock_sessions();
            match map.get(session_id) {
                Some(s) => Arc::clone(s),
                None => {
                    let _ = sender.send(&json!({
                        "type": "rec-error",
                        "session": session_id,
                        "message": "Sesión de grabación inválida."
                    }));
                    return;
                }
            }
        };

        let raw = match BASE64_STANDARD.decode(data) {
            Ok(bytes) => bytes,
            Err(e) => {
                let _ = sender.send(&json!({
                    "type": "rec-error",
                    "session": session_id,
                    "message": format!("Error decodificando base64: {}", e)
                }));
                return;
            }
        };

        let _guard = sess.write_lock.lock().unwrap_or_else(|e| e.into_inner());

        let written = sess.bytes.load(Ordering::Relaxed);
        if written + raw.len() as u64 > REC_SESSION_MAX_BYTES {
            let _ = sender.send(&json!({
                "type": "rec-error",
                "session": session_id,
                "message": "La sesión de grabación supera el máximo de 4 GB."
            }));
            return;
        }

        let target_path = if track == "audio" {
            &sess.audio_path
        } else {
            &sess.video_path
        };

        let mut file = match OpenOptions::new()
            .create(true)
            .append(true)
            .open(target_path)
        {
            Ok(f) => f,
            Err(e) => {
                let _ = sender.send(&json!({
                    "type": "rec-error",
                    "session": session_id,
                    "message": format!("Error abriendo archivo de track: {}", e)
                }));
                return;
            }
        };

        if let Err(e) = file.write_all(&raw) {
            let _ = sender.send(&json!({
                "type": "rec-error",
                "session": session_id,
                "message": format!("Error escribiendo chunk: {}", e)
            }));
            return;
        }
        sess.bytes.fetch_add(raw.len() as u64, Ordering::Relaxed);

        let _ = sender.send(&json!({
            "type": "rec-appended",
            "session": session_id,
            "bytes": raw.len()
        }));
    }

    pub fn end(&self, session_id: &str, filename: Option<&str>, sender: MessageSender) {
        let sess = {
            let mut map = self.lock_sessions();
            map.remove(session_id)
        };

        let sess = match sess {
            Some(s) => s,
            None => {
                let _ = sender.send(&json!({
                    "type": "rec-error",
                    "session": session_id,
                    "message": "Sesión de grabación inválida o ya finalizada."
                }));
                return;
            }
        };

        let fname = filename.unwrap_or("grabacion").to_string();
        std::thread::spawn(move || {
            finish_recording(sess, &fname, sender);
        });
    }

    pub fn cancel(&self, session_id: &str, sender: &MessageSender) {
        let sess = {
            let mut map = self.lock_sessions();
            map.remove(session_id)
        };

        // Al soltar el Arc (y cualquier clon en vuelo), el TempDir borra el
        // directorio de la sesión.
        drop(sess);

        let _ = sender.send(&json!({
            "type": "rec-cancelled",
            "session": session_id
        }));
    }
}

/// Barrido de arranque: borra directorios `operant-rec-*` de más de 24 h
/// (restos de sesiones de un host anterior que murió sin limpiar).
fn sweep_stale_rec_dirs() {
    let tmp = std::env::temp_dir();
    let entries = match fs::read_dir(&tmp) {
        Ok(e) => e,
        Err(_) => return,
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("operant-rec-") {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if !meta.is_dir() {
            continue;
        }
        let modified = match meta.modified() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if let Ok(age) = now.duration_since(modified) {
            if age > STALE_REC_AGE {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
}

fn finish_recording(sess: Arc<RecSession>, filename: &str, sender: MessageSender) {
    // El TempDir de `sess` se borra al soltar el Arc al salir de esta función.
    let ffmpeg = match detect("ffmpeg") {
        Some(d) => d,
        None => {
            let _ = sender.send(&json!({
                "type": "rec-error",
                "message": "ffmpeg no está instalado. Abre el panel -> Herramientas -> Instalar."
            }));
            return;
        }
    };

    let out_dir = output_dir();
    let _ = fs::create_dir_all(&out_dir);

    let mut base = sanitize_filename(filename);
    if let Some(pos) = base.rfind('.') {
        base.truncate(pos);
    }
    if base.is_empty() {
        base = "grabacion".to_string();
    }

    let mut out_path = out_dir.join(format!("{}.mp4", base));
    let mut n = 1;
    while out_path.exists() {
        out_path = out_dir.join(format!("{} ({}).mp4", base, n));
        n += 1;
    }

    let v_size = fs::metadata(&sess.video_path).map(|m| m.len()).unwrap_or(0);
    let a_size = fs::metadata(&sess.audio_path).map(|m| m.len()).unwrap_or(0);

    if v_size <= 1024 && a_size <= 1024 {
        let _ = sender.send(&json!({
            "type": "rec-error",
            "message": "La grabación no contiene suficientes datos multimedia."
        }));
        return;
    }

    let _ = sender.send(&json!({ "type": "ffmpeg-progress", "phase": "process", "progress": 0 }));

    let mut cmd = create_no_window_cmd(&ffmpeg.path);
    cmd.arg("-y");

    if v_size > 1024 {
        cmd.args(["-i", &sess.video_path.to_string_lossy()]);
    }
    if a_size > 1024 {
        cmd.args(["-i", &sess.audio_path.to_string_lossy()]);
    }

    cmd.args([
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "-progress",
        "pipe:1",
        "-nostats",
        &out_path.to_string_lossy(),
    ]);

    // Drain de ambos pipes + timeout: antes esto era `cmd.output()` sin plazo,
    // con el tail de stderr rebanado a mano (y un panic si el corte caía a
    // mitad de un carácter multibyte).
    let (status, stderr_tail) =
        match run_capture_streaming_timeout(&mut cmd, Some(FINISH_TIMEOUT), |_line| {}) {
            Ok(v) => v,
            Err(e) => {
                let _ = sender.send(&json!({
                    "type": "rec-error",
                    "message": format!("Error ejecutando ffmpeg para finalizar grabación: {}", e)
                }));
                return;
            }
        };

    if !status.success() || !looks_like_real_media(&out_path) {
        let trimmed_err = truncate_bytes_suffix(&stderr_tail, 400);
        let _ = sender.send(&json!({
            "type": "rec-error",
            "message": format!("ffmpeg no pudo ensamblar la grabación: {}", trimmed_err)
        }));
        return;
    }

    // Progreso final antes del done.
    let _ = sender.send(&json!({ "type": "ffmpeg-progress", "phase": "process", "progress": 100 }));

    let size_after = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
    let _ = sender.send(&json!({
        "type": "ffmpeg-done",
        "output": out_path.to_string_lossy(),
        "name": out_path.file_name().unwrap_or_default().to_string_lossy(),
        "sizeAfter": size_after
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cola_de_error_multibyte_no_panea() {
        // Regresión: `&err_tail[err_tail.len() - 400..]` paniqueaba si el
        // corte caía a mitad de un carácter. El sufijo de 400 bytes sobre una
        // cola de '€' (3 bytes) debe alinearse a frontera.
        let tail = "€".repeat(200); // 600 bytes
        let out = truncate_bytes_suffix(&tail, 400);
        assert!(tail.is_char_boundary(tail.len() - out.len()));
        assert!(out.len() <= 400);
        assert!(!out.is_empty());
    }

    #[test]
    fn sanitize_recorder_aplica_tope() {
        let out = sanitize_filename(&"á".repeat(500));
        assert!(out.len() <= 200);
    }

    #[test]
    fn el_tempdir_de_la_sesion_vive_en_la_sesion() {
        // La sesión conserva su TempDir (nada de mem::forget): al crear una
        // sesión real con el manager, su directorio existe y al soltarla
        // desaparece el Arc... aquí solo comprobamos el invariante de tipos:
        // RecSession contiene el TempDir.
        let td = tempfile::Builder::new()
            .prefix("operant-rec-")
            .tempdir()
            .unwrap();
        let p = td.path().to_path_buf();
        assert!(p.exists());
        let sess = RecSession {
            video_path: p.join("video.bin"),
            audio_path: p.join("audio.bin"),
            dir: td,
            bytes: AtomicU64::new(0),
            write_lock: Mutex::new(()),
        };
        assert!(sess.dir.path().exists());
    }
}
