// src/proc.rs — Ejecución de subprocesos sin deadlocks, con diagnóstico y
// con TIMEOUT (deadline + kill).
//
// EL DEFECTO QUE ESTE MÓDULO ARREGLA
// ----------------------------------
// ffmpeg_ops.rs y ytdl.rs configuraban el proceso con:
//
//     .stdout(Stdio::piped())
//     .stderr(Stdio::piped());   // <- pipeado pero NUNCA leído
//
// y luego solo leían `child.stdout`. Eso es un deadlock clásico de tubería: el
// búfer del pipe del stderr es de tamaño finito (64 KB en Linux/macOS, 4 KB en
// Windows). En cuanto el hijo escribe más de ese tamaño y nadie lo drena,
// `write()` se bloquea dentro del hijo; al dejar de escribir, stdout también se
// queda quieto; el reader de stdout se bloquea esperando más; y el proceso
// padre espera para siempre con `child.wait()`.
//
// ffmpeg con loglevel `info` escribe al menos una línea por segmento HLS: con
// 1.500 segmentos se supera el límite holgadamente. yt-dlp escribe la mayoría de
// sus diagnósticos (que además son LA información útil cuando algo falla) a
// stderr. El síntoma era: la UI se queda en "Procesando…" para siempre, sin
// `ffmpeg-done` ni `ffmpeg-error`, y dos procesos zombis.
//
// LA SOLUCIÓN
// -----------
// Drenar stderr en un hilo dedicado mientras stdout se lee (y se procesa línea
// a línea) en otro hilo que entrega por un canal. Se conservan las dos
// propiedades que se necesitan:
//
//   · stdout queda limpio para el progreso (`-progress pipe:1` va por stdout),
//     así que las líneas `out_time_us=` se siguen parseando igual.
//   · stderr se conserva como DIAGNÓSTICO: se guarda una ventana de los últimos
//     N bytes para incluirla en el mensaje de error. Antes el error solo decía
//     "ffmpeg terminó con error (código 1)", que es inaccionable; ahora dice
//     exactamente por qué.
//
// TIMEOUTS
// --------
// Ningún hijo puede vivir para siempre: todas las ejecuciones reciben un
// deadline. El hilo principal hace polling con `try_wait()` cada ~50 ms (y tras
// cada línea de stdout en el modo streaming); si vence el plazo, mata al
// ÁRBOL (grupo de procesos en unix, taskkill /T en windows) y espera la
// salida. El timeout queda anotado en el tail de stderr para que el mensaje
// de error lo diga. Matar solo al hijo directo no basta: un nieto que hereda
// los pipes (un `sleep` tras un `sh`, un ffmpeg hijo de yt-dlp) deja los
// hilos lectores bloqueados en read() y el join posterior esperaba a que el
// nieto terminara por su cuenta — el timeout no mandaba nada. Por eso el
// hijo nace en su propio grupo y, aun así, el join tiene una gracia acotada:
// si algo escapó del grupo aferrado a un pipe, esta función devuelve el
// control igualmente en vez de colgar al host.

use std::io::{self, BufRead, BufReader, Read};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

/// Bytes de stderr que se conservan para el diagnóstico final.
const STDERR_TAIL_BYTES: usize = 8 * 1024;

/// Intervalo de polling del deadline mientras el hijo corre.
const POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Ventana deslizante de los últimos bytes escritos en stderr.
///
/// No crece sin límite: si el hijo escribe 1 GB de logs, solo se conservan los
/// últimos 8 KB, que son los que importan (el error suele estar al final).
#[derive(Debug, Default)]
pub struct StderrTail {
    buf: Vec<u8>,
}

impl StderrTail {
    pub fn new() -> Self {
        Self { buf: Vec::new() }
    }

    pub fn push(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        self.buf.extend_from_slice(chunk);
        if self.buf.len() > STDERR_TAIL_BYTES {
            let excess = self.buf.len() - STDERR_TAIL_BYTES;
            self.buf.drain(..excess);
        }
    }

    /// Texto legible del tail. Los bytes inválidos se sustituyen en lugar de
    /// perder todo el diagnóstico por un carácter inválido.
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.buf).trim().to_string()
    }

    /// Últimas `lines` líneas, para no volcar 8 KB de XML en un popup.
    pub fn last_lines(&self, lines: usize) -> String {
        let text = self.text();
        if lines == 0 || text.is_empty() {
            return String::new();
        }
        let all: Vec<&str> = text.lines().collect();
        let from = all.len().saturating_sub(lines);
        all[from..].join("\n")
    }
}

fn lock_tail(tail: &Arc<Mutex<StderrTail>>) -> std::sync::MutexGuard<'_, StderrTail> {
    tail.lock().unwrap_or_else(|e| e.into_inner())
}

/// Gracia máxima para esperar a un hilo lector tras matar al árbol. Con el
/// grupo muerto los pipes llegan a EOF al instante; la gracia solo cubre a
/// un proceso escapado del grupo que aferre un pipe heredado.
const JOIN_GRACE: Duration = Duration::from_secs(2);

/// Hace join con plazo: si el hilo sigue vivo pasada la gracia se lo suelta
/// (detach al soltar el handle) en vez de colgar a quien llamó. El hilo
/// terminará por su cuenta cuando el pipe cierre de verdad.
fn join_with_grace<T>(handle: std::thread::JoinHandle<T>, grace: Duration) -> Option<T> {
    let started = Instant::now();
    while !handle.is_finished() {
        if started.elapsed() >= grace {
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    handle.join().ok()
}

/// Pone al hijo en su propio grupo de procesos (unix) para que al vencer el
/// deadline se pueda matar al árbol entero de una vez.
fn put_in_own_group(cmd: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(not(unix))]
    {
        let _ = cmd;
    }
}

/// Mata al hijo y a cuanto haya colgado de él: grupo de procesos en unix
/// (el hijo es líder porque arrancó con `process_group(0)`), árbol con
/// taskkill /T en windows, y siempre el `kill()` directo como red.
fn kill_tree(child: &mut Child) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
}

/// Un paso de polling: si el hijo terminó, su estado; si venció el deadline,
/// lo mata y devuelve el estado resultante; si no, `None`.
fn poll_once(
    child: &mut Child,
    deadline: Option<Instant>,
    timed_out: &mut bool,
) -> io::Result<Option<ExitStatus>> {
    if let Some(status) = child.try_wait()? {
        return Ok(Some(status));
    }
    if let Some(dl) = deadline {
        if Instant::now() >= dl {
            *timed_out = true;
            kill_tree(child);
            return child.wait().map(Some);
        }
    }
    Ok(None)
}

/// Espera al hijo pollando cada ~50 ms hasta que salga o venza el deadline.
fn reap_with_deadline(
    child: &mut Child,
    deadline: Option<Instant>,
    timed_out: &mut bool,
) -> io::Result<ExitStatus> {
    loop {
        if let Some(status) = poll_once(child, deadline, timed_out)? {
            return Ok(status);
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

fn spawn_stderr_thread(
    child: &mut Child,
) -> (Arc<Mutex<StderrTail>>, Option<std::thread::JoinHandle<()>>) {
    let tail = Arc::new(Mutex::new(StderrTail::new()));
    let handle = child.stderr.take().map(|mut err| {
        let sink = Arc::clone(&tail);
        std::thread::spawn(move || {
            // Lectura por bloques (no por líneas) a propósito: el tail son
            // bytes, y una línea de log puede ser larguísima; además así no
            // falla nunca por una secuencia UTF-8 partida entre dos lecturas.
            let mut buf = [0u8; 8192];
            loop {
                match err.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if let Ok(mut guard) = sink.lock() {
                            guard.push(&buf[..n]);
                        }
                    }
                    Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        })
    });
    (tail, handle)
}

/// Ejecuta `cmd` drenando AMBOS pipes con un deadline opcional. Invoca
/// `on_stdout_line` por cada línea de stdout. Si vence el plazo, mata al hijo
/// y lo anota en el tail de stderr devuelto.
///
/// Devuelve el estado de salida y el tail de stderr. No puede colgarse ni por
/// culpa de la cantidad de salida del hijo ni porque el hijo no termine.
pub fn run_capture_streaming_timeout<F>(
    cmd: &mut Command,
    timeout: Option<Duration>,
    mut on_stdout_line: F,
) -> io::Result<(ExitStatus, String)>
where
    F: FnMut(&str),
{
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    put_in_own_group(cmd);

    let deadline = timeout.map(|t| Instant::now() + t);
    let mut child = cmd.spawn()?;

    let (tail, stderr_thread) = spawn_stderr_thread(&mut child);

    // --- stdout: hilo lector -> canal ---
    // Leer stdout en el hilo principal impediría pollar `try_wait`: un hijo
    // mudo nos bloquearía en `lines()` para siempre aunque haya deadline.
    let (tx, rx) = mpsc::channel::<String>();
    let stdout_thread = child.stdout.take().map(|out| {
        std::thread::spawn(move || {
            let reader = BufReader::new(out);
            for line in reader.lines() {
                match line {
                    Ok(l) => {
                        if tx.send(l).is_err() {
                            break;
                        }
                    }
                    Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        })
    });

    let mut timed_out = false;
    let mut status: Option<ExitStatus> = None;
    loop {
        // Poll en cada vuelta (también tras cada línea): si el hijo produce
        // salida sin parar, el deadline no puede quedar sin comprobar.
        if let Some(s) = poll_once(&mut child, deadline, &mut timed_out)? {
            status = Some(s);
            break;
        }
        match rx.recv_timeout(POLL_INTERVAL) {
            Ok(line) => on_stdout_line(&line),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    let status = match status {
        Some(s) => s,
        None => reap_with_deadline(&mut child, deadline, &mut timed_out)?,
    };

    if let Some(handle) = stdout_thread {
        let _ = join_with_grace(handle, JOIN_GRACE);
    }
    if let Some(handle) = stderr_thread {
        let _ = join_with_grace(handle, JOIN_GRACE);
    }

    if timed_out {
        let note = format!(
            "[timeout: proceso terminado tras {:?} sin responder]",
            timeout.unwrap_or_default()
        );
        lock_tail(&tail).push(note.as_bytes());
    }
    let tail_text = lock_tail(&tail).text();
    Ok((status, tail_text))
}

/// Ejecuta capturando ambas salidas sin procesar líneas, con deadline
/// opcional. Para comandos cortos (probe, listado de formatos) donde el
/// progreso no importa.
pub fn run_capture_both_timeout(
    cmd: &mut Command,
    timeout: Option<Duration>,
) -> io::Result<(ExitStatus, String, String)> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    put_in_own_group(cmd);

    let deadline = timeout.map(|t| Instant::now() + t);
    let mut child = cmd.spawn()?;

    let (tail, stderr_thread) = spawn_stderr_thread(&mut child);

    let stdout_thread = child.stdout.take().map(|mut out| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = out.read_to_end(&mut buf);
            buf
        })
    });

    let mut timed_out = false;
    let status = reap_with_deadline(&mut child, deadline, &mut timed_out)?;

    let stdout_buf = match stdout_thread {
        Some(handle) => join_with_grace(handle, JOIN_GRACE).unwrap_or_default(),
        None => Vec::new(),
    };
    if let Some(handle) = stderr_thread {
        let _ = join_with_grace(handle, JOIN_GRACE);
    }

    if timed_out {
        let note = format!(
            "[timeout: proceso terminado tras {:?} sin responder]",
            timeout.unwrap_or_default()
        );
        lock_tail(&tail).push(note.as_bytes());
    }
    let stderr_text = lock_tail(&tail).text();
    Ok((
        status,
        String::from_utf8_lossy(&stdout_buf).to_string(),
        stderr_text,
    ))
}

/// Mensaje de error con el diagnóstico real del proceso.
///
/// Antes: `format!("ffmpeg terminó con error (código {:?}).", s.code())` — sin
/// ninguna información accionable. Ahora incluye las últimas líneas de stderr,
/// que es donde ffmpeg y yt-dlp dicen qué les pasa.
pub fn describe_failure(
    tool: &str,
    status: ExitStatus,
    stderr_tail: &str,
    max_lines: usize,
) -> String {
    let mut tail = StderrTail::new();
    tail.push(stderr_tail.as_bytes());
    let detail = tail.last_lines(max_lines);

    let reason = match status.code() {
        Some(c) => format!("código de salida {}", c),
        None => "terminado por una señal".to_string(),
    };

    if detail.is_empty() {
        format!("{} terminó con error ({}).", tool, reason)
    } else {
        format!("{} terminó con error ({}): {}", tool, reason, detail)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tail_conserva_la_ventana_final() {
        let mut t = StderrTail::new();
        // 10 KB de datos: solo deben sobrevivir los últimos 8 KB.
        let chunk = vec![b'x'; 4096];
        t.push(&chunk);
        t.push(&chunk);
        t.push(&chunk);
        assert!(t.buf.len() <= STDERR_TAIL_BYTES);
        assert_eq!(t.buf.len(), STDERR_TAIL_BYTES);
    }

    #[test]
    fn tail_ignora_chunks_vacios() {
        let mut t = StderrTail::new();
        t.push(&[]);
        assert!(t.buf.is_empty());
        assert_eq!(t.text(), "");
    }

    #[test]
    fn tail_texto_quita_espacios_sobrantes() {
        let mut t = StderrTail::new();
        t.push(b"  hola\n\n");
        assert_eq!(t.text(), "hola");
    }

    #[test]
    fn last_lines_devuelve_la_cola() {
        let mut t = StderrTail::new();
        t.push(b"l1\nl2\nl3\nl4\nl5\n");
        assert_eq!(t.last_lines(2), "l4\nl5");
        assert_eq!(t.last_lines(0), "");
        assert_eq!(t.last_lines(99), "l1\nl2\nl3\nl4\nl5");
    }

    #[test]
    fn last_lines_tolera_utf8_invalido() {
        // Un stderr binario o truncado no puede perder todo el diagnóstico por
        // un byte inválido.
        let mut t = StderrTail::new();
        t.push(&[0x41, 0xff, 0xfe, 0x42]);
        assert!(t.text().contains('A'));
        assert!(t.text().contains('B'));
    }

    /// EL test del defecto: un hijo que escribe mucho más que el búfer del pipe
    /// en stderr DEBE completar. Antes se colgaba para siempre.
    ///
    /// Existe en las dos plataformas a propósito: el bug del pipe depende del
    /// tamaño del búfer del kernel (4 KB en Windows, 64 KB en Linux/macOS), así
    /// que un test que solo corre en Unix no demuestra nada en el SO donde se
    /// desarrolla y distribuye el host.
    #[cfg(windows)]
    #[test]
    fn no_se_cuelga_con_stderr_enorme() {
        let mut cmd = Command::new("cmd");
        cmd.arg("/C")
            .arg("for /L %i in (1,1,20000) do @echo linea de log bastante larga para llenar el pipe 0123456789 1>&2 & echo out_ok");
        let mut saw_stdout = false;
        let (status, tail) =
            run_capture_streaming_timeout(&mut cmd, Some(Duration::from_secs(60)), |line| {
                if line.contains("out_ok") {
                    saw_stdout = true;
                }
            })
            .expect("spawn");
        assert!(status.success(), "el hijo debe completar con éxito");
        assert!(saw_stdout, "stdout debe leerse completo");
        assert!(!tail.is_empty(), "stderr debe capturarse");
        assert!(
            tail.len() <= STDERR_TAIL_BYTES,
            "el tail debe seguir acotado"
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn no_se_cuelga_con_stderr_enorme() {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg("i=0; while [ $i -lt 20000 ]; do echo 'linea de log bastante larga para llenar el pipe 0123456789' >&2; i=$((i+1)); done; echo out_ok");
        let mut saw_stdout = false;
        let (status, tail) =
            run_capture_streaming_timeout(&mut cmd, Some(Duration::from_secs(60)), |line| {
                if line.contains("out_ok") {
                    saw_stdout = true;
                }
            })
            .expect("spawn");
        assert!(status.success(), "el hijo debe completar con éxito");
        assert!(saw_stdout, "stdout debe leerse completo");
        assert!(!tail.is_empty(), "stderr debe capturarse");
        assert!(
            tail.len() <= STDERR_TAIL_BYTES,
            "el tail debe seguir acotado"
        );
    }

    #[cfg(windows)]
    #[test]
    fn run_capture_both_devuelve_ambas_salidas() {
        let mut cmd = Command::new("cmd");
        cmd.arg("/C")
            .arg("echo SALIDA & echo ERROR 1>&2 & exit /B 3");
        let (status, stdout, stderr) =
            run_capture_both_timeout(&mut cmd, Some(Duration::from_secs(60))).expect("spawn");
        assert_eq!(status.code(), Some(3));
        assert!(stdout.contains("SALIDA"), "{}", stdout);
        assert!(stderr.contains("ERROR"), "{}", stderr);
    }

    #[cfg(not(windows))]
    #[test]
    fn run_capture_both_devuelve_ambas_salidas() {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg("echo SALIDA; echo ERROR >&2; exit 3");
        let (status, stdout, stderr) =
            run_capture_both_timeout(&mut cmd, Some(Duration::from_secs(60))).expect("spawn");
        assert_eq!(status.code(), Some(3));
        assert!(stdout.contains("SALIDA"));
        assert!(stderr.contains("ERROR"));
    }

    /// Un hijo que nunca termina debe ser matado al vencer el deadline, no
    /// esperado para siempre. El test tarda ~200 ms, no los 30 s del `sleep`.
    #[cfg(not(windows))]
    #[test]
    fn timeout_mata_al_hijo_colgado() {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg("echo antes; sleep 30");
        let started = Instant::now();
        let (status, tail) =
            run_capture_streaming_timeout(&mut cmd, Some(Duration::from_millis(250)), |_line| {})
                .expect("spawn");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "debe matar, no esperar"
        );
        assert!(!status.success(), "un hijo matado por timeout no es éxito");
        assert!(
            tail.contains("timeout"),
            "el tail debe anotar el timeout: {}",
            tail
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn timeout_en_capture_both_tambien_mata() {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg("sleep 30");
        let started = Instant::now();
        let (status, _stdout, stderr) =
            run_capture_both_timeout(&mut cmd, Some(Duration::from_millis(250))).expect("spawn");
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(!status.success());
        assert!(stderr.contains("timeout"), "{}", stderr);
    }

    /// Regresión CI (30,01s): un nieto en segundo plano hereda stdout/stderr
    /// y, aunque el shell muera al vencer el plazo, el pipe no llega a EOF
    /// hasta que el nieto termina. El timeout debe matar al grupo entero y
    /// volver mucho antes de que el nieto despierte, no esperar sus 30s.
    #[cfg(not(windows))]
    #[test]
    fn timeout_mata_tambien_al_nieto_que_hereda_el_pipe() {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg("sleep 30 & wait");
        let started = Instant::now();
        let (status, _stdout, stderr) =
            run_capture_both_timeout(&mut cmd, Some(Duration::from_millis(250))).expect("spawn");
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "debe matar al nieto, no esperar a que termine: {:?}",
            started.elapsed()
        );
        assert!(!status.success());
        assert!(stderr.contains("timeout"), "{}", stderr);
    }

    #[cfg(not(windows))]
    #[test]
    fn describe_failure_incluye_el_diagnostico() {
        // ExitStatus se construye distinto en cada plataforma; se usa el
        // verificador real del sistema para no depender de `from_raw`.
        let status = real_exit_status(1);
        let msg = describe_failure(
            "ffmpeg",
            status,
            "moov atom not found\nInvalid data found",
            5,
        );
        assert!(msg.contains("ffmpeg"));
        assert!(msg.contains("Invalid data found"), "{}", msg);
    }

    #[test]
    fn describe_failure_sin_stderr_sigue_siendo_util() {
        let status = real_exit_status(0);
        let msg = describe_failure("ffmpeg", status, "", 5);
        assert!(msg.contains("ffmpeg"));
    }

    /// Ejecuta un comando trivial que termina con el código indicado y devuelve
    /// su ExitStatus real, para probar `describe_failure` sin inventarse un
    /// ExitStatus (que es específico de cada SO).
    fn real_exit_status(code: i32) -> ExitStatus {
        #[cfg(windows)]
        {
            let mut c = Command::new("cmd");
            c.arg("/C").arg("exit").arg(code.to_string());
            c.output().expect("cmd").status
        }
        #[cfg(not(windows))]
        {
            let mut c = Command::new("sh");
            c.arg("-c").arg(format!("exit {}", code));
            c.output().expect("sh").status
        }
    }
}
