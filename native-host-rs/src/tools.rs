use regex::Regex;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::protocol::MessageSender;

pub const YTDLP_DL_URL: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/";
#[cfg_attr(not(windows), allow(dead_code))]
pub const GYAN_FFMPEG_URL: &str =
    "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip";
#[cfg(not(windows))]
pub const BTBN_DL_URL: &str = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/";
pub const GH_UA: &str = "operant/0.5.2";

/// Techo de descarga de yt-dlp (el binario pesa ~20 MB; 100 MB es holgado).
pub const YTDLP_MAX_BYTES: u64 = 100 * 1024 * 1024;
/// Techo para archivos de herramientas (zip/tar de ffmpeg) y descargas de
/// medios directos de ffmpeg: 500 MB.
pub const MEDIA_MAX_BYTES: u64 = 500 * 1024 * 1024;
/// Techo del zip/tar de ffmpeg descargado: 500 MB.
pub const TOOL_ARCHIVE_MAX_BYTES: u64 = 500 * 1024 * 1024;
/// Extracción de archivos de herramientas: entrada ≤ 500 MB, total ≤ 1 GB.
const EXTRACT_ENTRY_MAX_BYTES: u64 = 500 * 1024 * 1024;
const EXTRACT_TOTAL_MAX_BYTES: u64 = 1024 * 1024 * 1024;
/// TTL de las cachés en memoria de estado de herramientas y de la última
/// versión de yt-dlp.
const STATUS_CACHE_TTL: Duration = Duration::from_secs(60);
/// Plazo de los probes de versión (`--version` / `-version`).
pub const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(20);

/// Directorio HOME del usuario. Nunca ".": si la variable no existe (o está
/// vacía), se cae a `<temp>/Operant`, que al menos es único por usuario/máquina
/// y no el directorio de trabajo del host.
pub fn home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(h) = std::env::var("USERPROFILE") {
            if !h.is_empty() {
                return PathBuf::from(h);
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(h) = std::env::var("HOME") {
            if !h.is_empty() {
                return PathBuf::from(h);
            }
        }
    }
    std::env::temp_dir().join("Operant")
}

pub fn bin_dir() -> PathBuf {
    // OPERANT_BIN solo vale si es absoluto: una ruta relativa dependería del
    // cwd del navegador y dispersaría los binarios sin diagnóstico.
    if let Ok(dir) = std::env::var("OPERANT_BIN") {
        let p = PathBuf::from(&dir);
        if !dir.trim().is_empty() && p.is_absolute() {
            return p;
        }
    }
    #[cfg(windows)]
    {
        if let Ok(base) = std::env::var("LOCALAPPDATA") {
            if !base.is_empty() {
                return PathBuf::from(base).join("Operant").join("bin");
            }
        }
        if let Ok(home) = std::env::var("USERPROFILE") {
            if !home.is_empty() {
                return PathBuf::from(home)
                    .join("AppData")
                    .join("Local")
                    .join("Operant")
                    .join("bin");
            }
        }
        std::env::temp_dir().join("Operant").join("bin")
    }
    #[cfg(not(windows))]
    {
        // Paridad con el host Python: ~/Operant/bin en Unix.
        home_dir().join("Operant").join("bin")
    }
}

pub fn output_dir() -> PathBuf {
    home_dir().join("Downloads").join("Operant")
}

pub fn create_no_window_cmd(exe: &Path) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new(exe);
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        cmd
    }
    #[cfg(not(windows))]
    {
        Command::new(exe)
    }
}

/// Trunca `s` a `max` BYTES sin partir un carácter UTF-8 (prefijo).
pub fn truncate_bytes_prefix(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut end = max;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Trunca `s` a sus últimos `max` BYTES sin partir un carácter UTF-8 (sufijo).
pub fn truncate_bytes_suffix(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut start = s.len() - max;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    &s[start..]
}

/// Sanea un nombre de fichero para usarlo en disco en cualquier plataforma:
///
/// - sustituye `<>:"/\|?*` y los caracteres de control por `_`,
/// - quita espacios al principio y puntos/espacios al final,
/// - evita nombres reservados de Windows (`CON`, `PRN`, `AUX`, `NUL`,
///   `COM1`..`COM9`, `LPT1`..`LPT9`, también con extensión) anteponiendo `_`,
/// - capa a 200 bytes por frontera de carácter.
///
/// Devuelve la cadena saneada (puede quedar vacía; el llamador decide).
pub fn sanitize_filename(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for ch in name.chars() {
        let cp = ch as u32;
        if matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            || cp < 0x20
            || cp == 0x7f
        {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let trimmed_end = out.trim_end_matches(['.', ' ']);
    let trimmed = trimmed_end.trim_start_matches(' ');
    let mut s = trimmed.to_string();

    let stem = s.split('.').next().unwrap_or("").to_ascii_uppercase();
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    if RESERVED.contains(&stem.as_str()) {
        s = format!("_{}", s);
    }

    truncate_bytes_prefix(&s, 200)
        .trim_end_matches(['.', ' '])
        .to_string()
}

/// ¿Permite OPERANT_ALLOW_PRIVATE=1 las URLs privadas/loopback?
pub fn allow_private_urls() -> bool {
    std::env::var("OPERANT_ALLOW_PRIVATE")
        .map(|v| v == "1")
        .unwrap_or(false)
}

/// Política de esquemas/hosts para todo lo que el host descarga o pasa a
/// ffmpeg/yt-dlp como URL:
///
/// - solo `http`/`https`,
/// - los IPs de metadatos de nube (169.254.169.254, fd00:ec2::254) están
///   bloqueados SIEMPRE (ni con OPERANT_ALLOW_PRIVATE),
/// - loopback, privadas, link-local, `localhost` y sufijo `.local` están
///   bloqueados salvo `OPERANT_ALLOW_PRIVATE=1` (p. ej. un servidor media
///   local de desarrollo).
///
/// La extracción del host ignora el userinfo (`http://u:p@host/`), así que
/// `http://example.com@169.254.169.254/` no engaña al check.
pub fn validate_http_url(url: &str) -> Result<(), String> {
    validate_http_url_with(url, allow_private_urls())
}

pub fn validate_http_url_with(url: &str, allow_private: bool) -> Result<(), String> {
    let url = url.trim();
    let lower = url.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("URL no permitida: solo se aceptan esquemas http/https".to_string());
    }
    let rest = &url[url.find("://").map(|i| i + 3).unwrap_or(url.len())..];
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let hostport = authority.rsplit('@').next().unwrap_or("");
    let host_raw = if let Some(stripped) = hostport.strip_prefix('[') {
        match stripped.find(']') {
            Some(end) => &stripped[..end],
            None => stripped,
        }
    } else {
        hostport.split(':').next().unwrap_or("")
    };
    let host = host_raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return Err("URL no permitida: sin host".to_string());
    }

    // Metadatos de nube: bloqueados siempre.
    if host == "169.254.169.254" || host == "fd00:ec2::254" {
        return Err("URL no permitida: dirección de metadatos de nube".to_string());
    }
    if allow_private {
        return Ok(());
    }

    if let Ok(ip) = host.parse::<IpAddr>() {
        if ip.is_loopback() || ip.is_unspecified() {
            return Err("URL no permitida: dirección loopback".to_string());
        }
        match ip {
            IpAddr::V4(v4) => {
                if v4.is_private() || v4.is_link_local() {
                    return Err("URL no permitida: dirección privada/link-local".to_string());
                }
                let o = v4.octets();
                // 0.0.0.0/8 («esta red») y CGNAT 100.64.0.0/10 no son hosts públicos.
                let cgnat = o[0] == 100 && (64..=127).contains(&o[1]);
                if o[0] == 0 || cgnat {
                    return Err("URL no permitida: dirección no pública".to_string());
                }
            }
            IpAddr::V6(v6) => {
                let seg0 = v6.segments()[0];
                let unique_local = seg0 & 0xfe00 == 0xfc00; // fc00::/7
                let link_local = seg0 & 0xffc0 == 0xfe80; // fe80::/10
                if unique_local || link_local {
                    return Err("URL no permitida: dirección privada/link-local".to_string());
                }
            }
        }
        return Ok(());
    }

    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") {
        return Err("URL no permitida: host local".to_string());
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct DetectedTool {
    pub path: PathBuf,
    pub source: &'static str,
    pub raw: String,
}

pub fn run_capture(exe: &Path, arg: &str) -> Option<String> {
    let mut cmd = create_no_window_cmd(exe);
    cmd.arg(arg);

    let (status, stdout, stderr) =
        crate::proc::run_capture_both_timeout(&mut cmd, Some(VERSION_PROBE_TIMEOUT)).ok()?;
    if !status.success() {
        return None;
    }
    let combined = format!("{}\n{}", stdout, stderr).trim().to_string();
    if combined.is_empty() {
        None
    } else {
        Some(combined)
    }
}

pub fn find_in_path(tool: &str) -> Option<PathBuf> {
    let path_var = std::env::var("PATH").ok()?;
    // En Windows solo .exe (nunca .bat/.cmd: no son ejecutables invocables de
    // forma segura sin shell, y un .bat en PATH sería una vía de inyección).
    let exts: Vec<&str> = if cfg!(windows) {
        vec![".exe", ""]
    } else {
        vec![""]
    };

    let sep = if cfg!(windows) { ';' } else { ':' };
    for dir in path_var.split(sep) {
        if dir.trim().is_empty() {
            continue; // segmento vacío = cwd implícito: se omite a propósito
        }
        let dir_path = Path::new(dir);
        for ext in &exts {
            let candidate = dir_path.join(format!("{}{}", tool, ext));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn detect(tool: &str) -> Option<DetectedTool> {
    let version_arg = if tool == "yt-dlp" {
        "--version"
    } else {
        "-version"
    };
    let bd = bin_dir();

    let exts: Vec<&str> = if cfg!(windows) {
        vec![".exe", ".cmd", ".bat"]
    } else {
        vec![""]
    };

    for ext in &exts {
        let cand = bd.join(format!("{}{}", tool, ext));
        if cand.is_file() {
            if let Some(raw) = run_capture(&cand, version_arg) {
                return Some(DetectedTool {
                    path: cand,
                    source: "app",
                    raw,
                });
            }
        }
    }

    if let Some(sys_path) = find_in_path(tool) {
        if let Some(raw) = run_capture(&sys_path, version_arg) {
            return Some(DetectedTool {
                path: sys_path,
                source: "system",
                raw,
            });
        }
    }

    None
}

pub fn parse_ytdlp_version(raw: &str) -> Option<String> {
    let re = Regex::new(r"(\d{4}\.\d{2}\.\d{2})").ok()?;
    re.captures(raw)
        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
}

pub fn parse_ffmpeg_version(raw: &str) -> Option<String> {
    raw.lines()
        .next()
        .map(|line| truncate_bytes_prefix(line.trim(), 80).to_string())
}

pub fn parse_version(tool: &str, raw: &str) -> Option<String> {
    if tool == "yt-dlp" {
        parse_ytdlp_version(raw)
    } else {
        parse_ffmpeg_version(raw)
    }
}

static LATEST_CACHE: Mutex<Option<(Instant, Result<String, String>)>> = Mutex::new(None);

fn fetch_ytdlp_latest_uncached() -> Result<String, String> {
    let agent = ureq::builder().redirects(0).user_agent(GH_UA).build();

    let asset = if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    };
    let url = format!("{}{}", YTDLP_DL_URL, asset);

    let resp = agent.head(&url).call();
    let location = match resp {
        Ok(r) => r.header("Location").map(|s| s.to_string()),
        Err(ureq::Error::Status(code, r)) if (300..=399).contains(&code) => {
            r.header("Location").map(|s| s.to_string())
        }
        _ => None,
    }
    .ok_or_else(|| {
        "no se pudo comprobar la última versión de yt-dlp (sin redirect de GitHub)".to_string()
    })?;

    let re =
        Regex::new(r"/releases/download/v?(\d{4}\.\d{2}\.\d{2})/").map_err(|e| e.to_string())?;
    re.captures(&location)
        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
        .ok_or_else(|| {
            format!(
                "no se pudo extraer la versión del redirect de yt-dlp (Location={:?})",
                truncate_bytes_prefix(&location, 80)
            )
        })
}

/// Última versión de yt-dlp (vía redirect de GitHub), con caché en memoria de
/// 60 s tanto para éxito como para error: `tools_status` y el handler
/// `check-updates` comparten una sola petición.
pub fn fetch_ytdlp_latest_checked() -> Result<String, String> {
    {
        let cache = LATEST_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, ref res)) = *cache {
            if at.elapsed() < STATUS_CACHE_TTL {
                return res.clone();
            }
        }
    }
    let res = fetch_ytdlp_latest_uncached();
    let mut cache = LATEST_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    *cache = Some((Instant::now(), res.clone()));
    res
}

pub fn tool_status(tool: &str) -> serde_json::Value {
    let det = match detect(tool) {
        Some(d) => d,
        None => {
            return json!({
                "tool": tool,
                "status": "not-installed",
                "path": null,
                "version": null,
                "source": null,
                "updateAvailable": false,
                "latestVersion": null,
                "updateCheckError": null
            });
        }
    };

    let version = parse_version(tool, &det.raw);
    let mut latest = None;
    let mut update_available = false;
    let mut update_check_error: Option<String> = None;

    if tool == "yt-dlp" {
        match fetch_ytdlp_latest_checked() {
            Ok(l) => {
                if let Some(ref v) = version {
                    update_available = l > *v;
                }
                latest = Some(l);
            }
            Err(e) => {
                // Paridad con el host Python: un fallo de red al comprobar se
                // reporta, no se disfraza de null (que se lee «sin novedades»).
                update_check_error = Some(e);
            }
        }
    }

    json!({
        "tool": tool,
        "status": "installed",
        "path": det.path.to_string_lossy(),
        "version": version,
        "source": det.source,
        "updateAvailable": update_available,
        "latestVersion": latest,
        "updateCheckError": update_check_error
    })
}

static STATUS_CACHE: Mutex<Option<(Instant, serde_json::Value)>> = Mutex::new(None);

/// Estado de herramientas con caché en memoria (TTL 60 s). Se invalida al
/// instalar/desinstalar (`invalidate_tools_status_cache`).
pub fn tools_status() -> serde_json::Value {
    {
        let cache = STATUS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, ref v)) = *cache {
            if at.elapsed() < STATUS_CACHE_TTL {
                return v.clone();
            }
        }
    }
    let v = tools_status_uncached();
    let mut cache = STATUS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    *cache = Some((Instant::now(), v.clone()));
    v
}

pub fn invalidate_tools_status_cache() {
    let mut cache = STATUS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    *cache = None;
}

fn tools_status_uncached() -> serde_json::Value {
    let yt = tool_status("yt-dlp");
    let ff = tool_status("ffmpeg");
    json!({
        "ytDlp": yt,
        "yt-dlp": yt,
        "ffmpeg": ff
    })
}

fn remove_file_propagate(p: &Path) -> Result<(), String> {
    match fs::remove_file(p) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("No se pudo eliminar {:?}: {}", p, e)),
    }
}

pub fn uninstall_tool(tool: &str) -> Result<(), String> {
    let bd = bin_dir();
    let exts: Vec<&str> = if cfg!(windows) {
        vec![".exe", ".cmd", ".bat", ""]
    } else {
        vec![""]
    };

    if tool == "yt-dlp" {
        for ext in &exts {
            remove_file_propagate(&bd.join(format!("yt-dlp{}", ext)))?;
        }
        // Restos temporales de una instalación interrumpida.
        remove_file_propagate(&bd.join("yt-dlp.new.exe"))?;
        remove_file_propagate(&bd.join("yt-dlp.new"))?;
        return Ok(());
    }

    if tool == "ffmpeg" {
        for sub in &["ffmpeg", "ffprobe", "ffplay"] {
            for ext in &exts {
                remove_file_propagate(&bd.join(format!("{}{}", sub, ext)))?;
            }
            remove_file_propagate(&bd.join(format!("{}.new.exe", sub)))?;
            remove_file_propagate(&bd.join(format!("{}.new", sub)))?;
        }
        return Ok(());
    }

    Err(format!(
        "Herramienta no soportada para desinstalación: {}",
        tool
    ))
}

fn download_impl<F>(
    url: &str,
    dest: &Path,
    max_bytes: u64,
    https_only: bool,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u32),
{
    validate_http_url(url)?;

    let mut builder = ureq::builder()
        .user_agent(GH_UA)
        .timeout(Duration::from_secs(120))
        .redirects(10);
    if https_only {
        builder = builder.https_only(true);
    }
    let agent = builder.build();

    let resp = agent
        .get(url)
        .call()
        .map_err(|e| format!("HTTP GET error: {}", e))?;
    let total: u64 = resp
        .header("Content-Length")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    if max_bytes > 0 && total > max_bytes {
        return Err(format!(
            "Descarga rechazada: el servidor anuncia {} bytes y el máximo permitido es {}",
            total, max_bytes
        ));
    }

    let mut reader = resp.into_reader();
    let mut file =
        File::create(dest).map_err(|e| format!("Error creando archivo {:?}: {}", dest, e))?;

    let mut buffer = [0u8; 65536];
    let mut got: u64 = 0;
    let mut last_pct = 0;

    loop {
        let n = reader
            .read(&mut buffer)
            .map_err(|e| format!("Error leyendo stream: {}", e))?;
        if n == 0 {
            break;
        }
        got += n as u64;
        if max_bytes > 0 && got > max_bytes {
            drop(file);
            let _ = fs::remove_file(dest);
            return Err(format!(
                "Descarga abortada: supera el máximo de {} bytes permitidos",
                max_bytes
            ));
        }
        file.write_all(&buffer[..n])
            .map_err(|e| format!("Error escribiendo en archivo: {}", e))?;

        if total > 0 {
            let pct = (got * 100).checked_div(total).unwrap_or(0).min(99) as u32;
            if pct != last_pct {
                last_pct = pct;
                on_progress(pct);
            }
        }
    }

    file.flush()
        .map_err(|e| format!("Error finalizando archivo: {}", e))?;
    Ok(())
}

/// Descarga de medios (segmentos DASH, archivos directos de ffmpeg-op).
/// `max_bytes` = 0 significa sin techo (no usar para entradas del cliente).
pub fn download_file_with_progress<F>(
    url: &str,
    dest: &Path,
    max_bytes: u64,
    on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u32),
{
    download_impl(url, dest, max_bytes, false, on_progress)
}

/// Descarga de herramientas: solo HTTPS y máximo de redirecciones acotado.
pub fn download_tool_file_with_progress<F>(
    url: &str,
    dest: &Path,
    max_bytes: u64,
    on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u32),
{
    download_impl(url, dest, max_bytes, true, on_progress)
}

/// Descarga un texto pequeño (ficheros *-SUMS) con techo de 1 MB.
fn fetch_text(url: &str) -> Result<String, String> {
    validate_http_url(url)?;
    let agent = ureq::builder()
        .user_agent(GH_UA)
        .timeout(Duration::from_secs(60))
        .redirects(10)
        .https_only(true)
        .build();
    let resp = agent
        .get(url)
        .call()
        .map_err(|e| format!("HTTP GET error: {}", e))?;
    let mut reader = resp.into_reader().take(1024 * 1024 + 1);
    let mut s = String::new();
    reader
        .read_to_string(&mut s)
        .map_err(|e| format!("Error leyendo respuesta: {}", e))?;
    if s.len() > 1024 * 1024 {
        return Err("Respuesta demasiado grande".to_string());
    }
    Ok(s)
}

/// SHA-256 de un fichero, en hex minúsculas.
pub fn sha256_hex_of_file(path: &Path) -> Result<String, String> {
    let mut file =
        File::open(path).map_err(|e| format!("Error abriendo {:?} para SHA-256: {}", path, e))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("Error leyendo {:?} para SHA-256: {}", path, e))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Busca `filename` en un contenido tipo `SHA2-256SUMS`
/// (`<hash>  <nombre>` por línea). Devuelve el hash en minúsculas.
pub fn parse_sha256_sums(content: &str, filename: &str) -> Option<String> {
    for line in content.lines() {
        let mut parts = line.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next().unwrap_or("");
        let name = name.strip_prefix('*').unwrap_or(name);
        if name == filename && hash.len() == 64 && hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

/// Verifica el SHA-256 de `path` contra `expected_hex`. Pensado para llamarse
/// ANTES de ejecutar el binario recién descargado: si no coincide, el llamador
/// debe abortar la instalación sin renombrar ni ejecutar nada.
pub fn verify_sha256_file(path: &Path, expected_hex: &str) -> Result<(), String> {
    let actual = sha256_hex_of_file(path)?;
    let expected = expected_hex.trim().to_ascii_lowercase();
    if actual == expected {
        Ok(())
    } else {
        Err(format!(
            "Verificación de integridad fallida para {:?}: SHA-256 esperado {}, obtenido {}",
            path, expected, actual
        ))
    }
}

fn make_executable(p: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(p) {
            let mut perms = meta.permissions();
            perms.set_mode(perms.mode() | 0o111);
            let _ = fs::set_permissions(p, perms);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = p;
    }
}

pub fn verify_and_install(
    tool: &str,
    tmp_exe: &Path,
    final_exe: &Path,
    sender: &MessageSender,
) -> Result<(), String> {
    make_executable(tmp_exe);

    let version_arg = if tool == "yt-dlp" {
        "--version"
    } else {
        "-version"
    };
    let raw = run_capture(tmp_exe, version_arg).ok_or_else(|| {
        "El binario descargado no responde (descarga corrupta o incompatible)".to_string()
    })?;

    let version = parse_version(tool, &raw)
        .ok_or_else(|| "No se pudo verificar la versión del binario descargado".to_string())?;

    if let Some(parent) = final_exe.parent() {
        let _ = fs::create_dir_all(parent);
    }

    // Reemplazo: primero rename directo; en Windows `rename` no sobrescribe un
    // destino existente, así que solo en ese caso se retira el viejo y se
    // reintenta — y solo hemos llegado aquí tras verificar que el binario
    // nuevo responde. Los errores se propagan (nunca se ignora un fallo de
    // reemplazo dejando el sistema a medias en silencio).
    match fs::rename(tmp_exe, final_exe) {
        Ok(()) => {}
        Err(first_err) => {
            if final_exe.exists() {
                fs::remove_file(final_exe).map_err(|e| {
                    format!("Error retirando el binario anterior {:?}: {}", final_exe, e)
                })?;
                fs::rename(tmp_exe, final_exe)
                    .map_err(|e| format!("Error en reemplazo a {:?}: {}", final_exe, e))?;
            } else {
                return Err(format!(
                    "Error en reemplazo a {:?}: {}",
                    final_exe, first_err
                ));
            }
        }
    }

    make_executable(final_exe);

    let _ = sender.send(&json!({
        "type": "tool-done",
        "tool": tool,
        "version": version,
        "path": final_exe.to_string_lossy()
    }));

    Ok(())
}

pub fn install_ytdlp(sender: MessageSender) {
    let tool = "yt-dlp";
    let bd = bin_dir();
    let _ = fs::create_dir_all(&bd);

    let asset = if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    };
    let tmp = bd.join(format!("{}.new.exe", tool));
    let final_exe = bd.join(asset);

    // Integridad (fail-closed): resolvemos la versión exacta del redirect
    // `latest`, bajamos el SHA2-256SUMS de ESA release y verificamos el
    // binario descargado de la URL versionada ANTES de ejecutarlo. Si el
    // checksum no se puede obtener, no se instala nada.
    let tag = match fetch_ytdlp_latest_checked() {
        Ok(t) => t,
        Err(e) => {
            let _ = sender.send(&json!({ "type": "tool-error", "tool": tool, "message": format!("No se pudo comprobar la versión de yt-dlp para verificar la descarga: {}", e) }));
            return;
        }
    };
    let versioned_base = format!(
        "https://github.com/yt-dlp/yt-dlp/releases/download/{}/",
        tag
    );
    let sums_url = format!("{}SHA2-256SUMS", versioned_base);
    let expected = match fetch_text(&sums_url)
        .ok()
        .and_then(|c| parse_sha256_sums(&c, asset))
    {
        Some(h) => h,
        None => {
            let _ = sender.send(&json!({ "type": "tool-error", "tool": tool, "message": "No se pudo obtener el SHA-256 oficial de yt-dlp; instalación abortada (fail-closed)." }));
            return;
        }
    };

    let _ = sender.send(
        &json!({ "type": "tool-progress", "tool": tool, "phase": "download", "progress": 0 }),
    );

    let s_clone = sender.clone();
    let download_res = download_tool_file_with_progress(
        &format!("{}{}", versioned_base, asset),
        &tmp,
        YTDLP_MAX_BYTES,
        move |p| {
            let _ = s_clone.send(&json!({ "type": "tool-progress", "tool": tool, "phase": "download", "progress": p }));
        },
    );

    if let Err(e) = download_res {
        let _ = fs::remove_file(&tmp);
        let _ = sender.send(&json!({ "type": "tool-error", "tool": tool, "message": format!("Fallo al descargar yt-dlp: {}", e) }));
        return;
    }

    let _ = sender
        .send(&json!({ "type": "tool-progress", "tool": tool, "phase": "verify", "progress": 99 }));
    if let Err(e) = verify_sha256_file(&tmp, &expected) {
        let _ = fs::remove_file(&tmp);
        let _ = sender.send(&json!({ "type": "tool-error", "tool": tool, "message": e }));
        return;
    }
    if let Err(e) = verify_and_install(tool, &tmp, &final_exe, &sender) {
        let _ = fs::remove_file(&tmp);
        let _ = sender.send(&json!({ "type": "tool-error", "tool": tool, "message": e }));
    }
}

/// Extrae de un zip los binarios pedidos (por nombre de fichero) a
/// `bd/<tool>.new[exe]`, con topes de tamaño (entrada ≤ 500 MB, total ≤ 1 GB).
/// Devuelve pares (tool, tmp, final).
fn extract_zip_binaries(
    zip_path: &Path,
    bd: &Path,
    wanted: &[&str],
    final_ext: &str,
) -> Result<Vec<(String, PathBuf, PathBuf)>, String> {
    let file = File::open(zip_path).map_err(|e| format!("Error abriendo zip de ffmpeg: {}", e))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("Error leyendo archivo zip: {}", e))?;

    let mut pairs = Vec::new();
    let mut total: u64 = 0;
    for i in 0..archive.len() {
        let mut item = match archive.by_index(i) {
            Ok(it) => it,
            Err(_) => continue,
        };
        let name = match item.enclosed_name() {
            Some(p) => p
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string(),
            None => continue,
        };
        if !wanted.contains(&name.as_str()) {
            continue;
        }
        if item.size() > EXTRACT_ENTRY_MAX_BYTES {
            return Err(format!(
                "Entrada {} del paquete supera el máximo de {} bytes",
                name, EXTRACT_ENTRY_MAX_BYTES
            ));
        }
        let tool_name = name.strip_suffix(".exe").unwrap_or(&name).to_string();
        let tmp_path = bd.join(format!(
            "{}.new{}",
            tool_name,
            if final_ext.is_empty() { "" } else { ".exe" }
        ));
        let final_path = bd.join(&name);

        let mut out =
            File::create(&tmp_path).map_err(|e| format!("Error creando {:?}: {}", tmp_path, e))?;
        let mut limited = (&mut item).take(EXTRACT_ENTRY_MAX_BYTES + 1);
        let written = io::copy(&mut limited, &mut out)
            .map_err(|e| format!("Error extrayendo {}: {}", name, e))?;
        if written > EXTRACT_ENTRY_MAX_BYTES {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Entrada {} del paquete supera el máximo de {} bytes",
                name, EXTRACT_ENTRY_MAX_BYTES
            ));
        }
        total += written;
        if total > EXTRACT_TOTAL_MAX_BYTES {
            let _ = fs::remove_file(&tmp_path);
            return Err("El paquete descomprimido supera el máximo de 1 GB".to_string());
        }
        pairs.push((tool_name, tmp_path, final_path));
    }
    Ok(pairs)
}

/// Extrae de un `.tar.xz` (BtbN, Linux) los binarios `ffmpeg`/`ffprobe` bajo
/// un directorio `bin/`, con los mismos topes que el zip.
#[cfg(target_os = "linux")]
fn extract_tarxz_binaries(
    archive_path: &Path,
    bd: &Path,
    wanted: &[&str],
) -> Result<Vec<(String, PathBuf, PathBuf)>, String> {
    let file =
        File::open(archive_path).map_err(|e| format!("Error abriendo tar de ffmpeg: {}", e))?;
    let decoder = xz2::read::XzDecoder::new(file);
    let mut tar = tar::Archive::new(decoder);

    let mut pairs = Vec::new();
    let mut total: u64 = 0;
    let entries = tar
        .entries()
        .map_err(|e| format!("Error leyendo archivo tar.xz: {}", e))?;
    for entry in entries {
        let mut entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let full = entry
            .path()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        let name = Path::new(&full)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        if !wanted.contains(&name.as_str()) || !full.contains("/bin/") {
            continue;
        }
        let declared = entry.header().size().unwrap_or(0);
        if declared > EXTRACT_ENTRY_MAX_BYTES {
            return Err(format!(
                "Entrada {} del paquete supera el máximo de {} bytes",
                name, EXTRACT_ENTRY_MAX_BYTES
            ));
        }
        let tmp_path = bd.join(format!("{}.new", name));
        let final_path = bd.join(&name);
        let mut out =
            File::create(&tmp_path).map_err(|e| format!("Error creando {:?}: {}", tmp_path, e))?;
        let mut limited = (&mut entry).take(EXTRACT_ENTRY_MAX_BYTES + 1);
        let written = io::copy(&mut limited, &mut out)
            .map_err(|e| format!("Error extrayendo {}: {}", name, e))?;
        if written > EXTRACT_ENTRY_MAX_BYTES {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Entrada {} del paquete supera el máximo de {} bytes",
                name, EXTRACT_ENTRY_MAX_BYTES
            ));
        }
        total += written;
        if total > EXTRACT_TOTAL_MAX_BYTES {
            let _ = fs::remove_file(&tmp_path);
            return Err("El paquete descomprimido supera el máximo de 1 GB".to_string());
        }
        pairs.push((name.clone(), tmp_path, final_path));
    }
    Ok(pairs)
}

pub fn install_ffmpeg(sender: MessageSender) {
    #[cfg(windows)]
    {
        install_ffmpeg_windows(sender);
    }
    #[cfg(not(windows))]
    {
        install_ffmpeg_unix(sender);
    }
}

#[cfg(windows)]
fn install_ffmpeg_windows(sender: MessageSender) {
    let bd = bin_dir();
    let _ = fs::create_dir_all(&bd);

    let _ = sender.send(
        &json!({ "type": "tool-progress", "tool": "ffmpeg", "phase": "download", "progress": 0 }),
    );

    let zip_path = bd.join("ffmpeg.download.zip");
    let s_clone = sender.clone();

    let download_res = download_tool_file_with_progress(
        GYAN_FFMPEG_URL,
        &zip_path,
        TOOL_ARCHIVE_MAX_BYTES,
        move |p| {
            let _ = s_clone.send(&json!({ "type": "tool-progress", "tool": "ffmpeg", "phase": "download", "progress": p }));
        },
    );

    if let Err(e) = download_res {
        let _ = fs::remove_file(&zip_path);
        let _ = sender.send(&json!({ "type": "tool-error", "tool": "ffmpeg", "message": format!("Fallo descargando ffmpeg: {}", e) }));
        return;
    }

    // Integridad (fail-closed): gyan publica `<zip>.sha256` junto al archivo.
    // El hash se verifica sobre el zip ANTES de extraer ni ejecutar nada.
    let sha_url = format!("{}.sha256", GYAN_FFMPEG_URL);
    let expected = fetch_text(&sha_url).ok().and_then(|c| {
        let trimmed = c.trim();
        if trimmed.len() == 64 && trimmed.chars().all(|x| x.is_ascii_hexdigit()) {
            Some(trimmed.to_ascii_lowercase())
        } else {
            parse_sha256_sums(&c, "ffmpeg-release-essentials.zip").or_else(|| {
                trimmed.split_whitespace().next().and_then(|t| {
                    if t.len() == 64 && t.chars().all(|x| x.is_ascii_hexdigit()) {
                        Some(t.to_ascii_lowercase())
                    } else {
                        None
                    }
                })
            })
        }
    });
    let expected = match expected {
        Some(h) => h,
        None => {
            let _ = fs::remove_file(&zip_path);
            let _ = sender.send(&json!({ "type": "tool-error", "tool": "ffmpeg", "message": "No se pudo obtener el SHA-256 oficial de ffmpeg (gyan.dev); instalación abortada (fail-closed)." }));
            return;
        }
    };
    if let Err(e) = verify_sha256_file(&zip_path, &expected) {
        let _ = fs::remove_file(&zip_path);
        let _ = sender.send(&json!({ "type": "tool-error", "tool": "ffmpeg", "message": e }));
        return;
    }

    let _ = sender.send(
        &json!({ "type": "tool-progress", "tool": "ffmpeg", "phase": "extract", "progress": 95 }),
    );

    let pairs = match extract_zip_binaries(&zip_path, &bd, &["ffmpeg.exe", "ffprobe.exe"], ".exe") {
        Ok(p) => p,
        Err(e) => {
            let _ = fs::remove_file(&zip_path);
            let _ = sender.send(&json!({ "type": "tool-error", "tool": "ffmpeg", "message": e }));
            return;
        }
    };

    let _ = fs::remove_file(&zip_path);

    if pairs.is_empty() {
        let _ = sender.send(&json!({ "type": "tool-error", "tool": "ffmpeg", "message": "No se encontraron ffmpeg.exe ni ffprobe.exe dentro del paquete." }));
        return;
    }

    let _ = sender.send(
        &json!({ "type": "tool-progress", "tool": "ffmpeg", "phase": "verify", "progress": 99 }),
    );
    for (tool_name, tmp_path, final_path) in pairs {
        if let Err(e) = verify_and_install(&tool_name, &tmp_path, &final_path, &sender) {
            let _ = fs::remove_file(&tmp_path);
            let _ = sender.send(&json!({ "type": "tool-error", "tool": &tool_name, "message": e }));
        }
    }
}

#[cfg(not(windows))]
fn install_ffmpeg_unix(sender: MessageSender) {
    let bd = bin_dir();
    let _ = fs::create_dir_all(&bd);

    // Activo BtbN por plataforma (los mismos que usa el host Python).
    #[cfg(target_os = "linux")]
    let (asset, is_tarxz) = ("ffmpeg-master-latest-linux64-gpl.tar.xz", true);
    #[cfg(target_os = "macos")]
    let (asset, is_tarxz) = (
        if std::env::consts::ARCH == "aarch64" {
            "ffmpeg-master-latest-macosarm64-gpl.zip"
        } else {
            "ffmpeg-master-latest-macos64-gpl.zip"
        },
        false,
    );
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let (asset, is_tarxz) = ("", false);

    if asset.is_empty() {
        let _ = sender.send(&json!({ "type": "tool-error", "tool": "ffmpeg", "message": "No hay builds de ffmpeg para esta plataforma Unix." }));
        return;
    }

    // Integridad (fail-closed): BtbN publica `checksums.sha256` en la release
    // `latest`. Sin hash del activo concreto, no se instala nada.
    let sums_url = format!("{}checksums.sha256", BTBN_DL_URL);
    let expected = match fetch_text(&sums_url)
        .ok()
        .and_then(|c| parse_sha256_sums(&c, asset))
    {
        Some(h) => h,
        None => {
            let _ = sender.send(&json!({ "type": "tool-error", "tool": "ffmpeg", "message": "No se pudo obtener el SHA-256 oficial de ffmpeg (BtbN); instalación abortada (fail-closed)." }));
            return;
        }
    };

    let url = format!("{}{}", BTBN_DL_URL, asset);
    let archive_path = bd.join(format!(
        "ffmpeg.download{}",
        if is_tarxz { ".tar.xz" } else { ".zip" }
    ));

    let _ = sender.send(
        &json!({ "type": "tool-progress", "tool": "ffmpeg", "phase": "download", "progress": 0 }),
    );
    let s_clone = sender.clone();
    let download_res = download_tool_file_with_progress(
        &url,
        &archive_path,
        TOOL_ARCHIVE_MAX_BYTES,
        move |p| {
            let _ = s_clone.send(&json!({ "type": "tool-progress", "tool": "ffmpeg", "phase": "download", "progress": p }));
        },
    );
    if let Err(e) = download_res {
        let _ = fs::remove_file(&archive_path);
        let _ = sender.send(&json!({ "type": "tool-error", "tool": "ffmpeg", "message": format!("Fallo descargando ffmpeg: {}", e) }));
        return;
    }

    if let Err(e) = verify_sha256_file(&archive_path, &expected) {
        let _ = fs::remove_file(&archive_path);
        let _ = sender.send(&json!({ "type": "tool-error", "tool": "ffmpeg", "message": e }));
        return;
    }

    let _ = sender.send(
        &json!({ "type": "tool-progress", "tool": "ffmpeg", "phase": "extract", "progress": 95 }),
    );

    #[cfg(target_os = "linux")]
    let pairs = if is_tarxz {
        extract_tarxz_binaries(&archive_path, &bd, &["ffmpeg", "ffprobe"])
    } else {
        extract_zip_binaries(&archive_path, &bd, &["ffmpeg", "ffprobe"], "")
    };
    #[cfg(not(target_os = "linux"))]
    let pairs = extract_zip_binaries(&archive_path, &bd, &["ffmpeg", "ffprobe"], "");
    let pairs = match pairs {
        Ok(p) => p,
        Err(e) => {
            let _ = fs::remove_file(&archive_path);
            let _ = sender.send(&json!({ "type": "tool-error", "tool": "ffmpeg", "message": e }));
            return;
        }
    };
    let _ = fs::remove_file(&archive_path);

    if pairs.is_empty() {
        let _ = sender.send(&json!({ "type": "tool-error", "tool": "ffmpeg", "message": "No se encontraron ffmpeg ni ffprobe dentro del paquete." }));
        return;
    }

    let _ = sender.send(
        &json!({ "type": "tool-progress", "tool": "ffmpeg", "phase": "verify", "progress": 99 }),
    );
    for (tool_name, tmp_path, final_path) in pairs {
        // verify_and_install pone +x en Unix antes de ejecutar el probe.
        if let Err(e) = verify_and_install(&tool_name, &tmp_path, &final_path, &sender) {
            let _ = fs::remove_file(&tmp_path);
            let _ = sender.send(&json!({ "type": "tool-error", "tool": &tool_name, "message": e }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // --- truncate_bytes_prefix / suffix: regresión de panics por frontera ---

    #[test]
    fn truncate_prefix_no_parte_caracteres_multibyte() {
        // 'á' ocupa 2 bytes: con 81 bytes de 'á', el corte a 80 cae justo en
        // frontera; diseñamos el caso que caía a mitad: 40 * 'á' = 80 bytes,
        // más '€' (3 bytes) pisando el límite de 81.
        let mut s = "á".repeat(40);
        s.push('€');
        s.push_str("resto");
        // len = 80 + 3 + 5 = 88. Corte a 81: partiría el '€'.
        let out = truncate_bytes_prefix(&s, 81);
        assert!(s.is_char_boundary(out.len()));
        assert_eq!(out.len(), 80);
        assert_eq!(out, "á".repeat(40));
    }

    #[test]
    fn truncate_prefix_en_cadena_corta_no_toca() {
        assert_eq!(truncate_bytes_prefix("hola", 80), "hola");
        assert_eq!(truncate_bytes_prefix("", 80), "");
    }

    #[test]
    fn truncate_suffix_no_parte_caracteres_multibyte() {
        // '€' (3 bytes) justo a caballo del corte por la izquierda.
        let mut s = String::from("prefijo-");
        s.push('€');
        s.push_str(&"b".repeat(10));
        // Queremos los últimos 11 bytes: 'b' x10 + 1 byte del '€' -> debe
        // retroceder hasta después del '€' (quedan 10 bytes).
        let out = truncate_bytes_suffix(&s, 11);
        assert_eq!(out, "b".repeat(10));
    }

    #[test]
    fn parse_ffmpeg_version_multibyte_no_panea() {
        // Primera línea de >80 bytes con multibyte en la frontera del corte.
        let mut line = "á".repeat(41); // 82 bytes
        line.push_str(" resto largo");
        let v = parse_ffmpeg_version(&line).unwrap();
        assert!(v.len() <= 80);
        assert!(line.is_char_boundary(v.len()));
    }

    // --- validate_http_url ---

    #[test]
    fn validate_acepta_publicas_http_y_https() {
        assert!(validate_http_url_with("https://cdn.example.com/v.mp4", false).is_ok());
        assert!(validate_http_url_with("http://cdn.example.com/v.mp4", false).is_ok());
        assert!(validate_http_url_with("HTTPS://CDN.Example.COM/v.mp4", false).is_ok());
        // Userinfo con host público: válido.
        assert!(validate_http_url_with("https://user:pass@cdn.example.com/v.mp4", false).is_ok());
    }

    #[test]
    fn validate_rechaza_otros_esquemas() {
        for u in [
            "file:///etc/passwd",
            "ftp://cdn.example.com/x",
            "javascript:alert(1)",
            "data:text/html;base64,SGk=",
            "//cdn.example.com/x",
            "cdn.example.com/x",
            "",
        ] {
            assert!(
                validate_http_url_with(u, false).is_err(),
                "debe rechazar: {}",
                u
            );
        }
    }

    #[test]
    fn validate_bloquea_metadatos_siempre() {
        for u in [
            "http://169.254.169.254/latest/meta-data/",
            "http://[fd00:ec2::254]/latest/meta-data/",
        ] {
            assert!(validate_http_url_with(u, false).is_err(), "{}", u);
            // Ni OPERANT_ALLOW_PRIVATE los desbloquea.
            assert!(
                validate_http_url_with(u, true).is_err(),
                "metadata siempre bloqueado: {}",
                u
            );
        }
    }

    #[test]
    fn validate_bloquea_privadas_y_locales() {
        for u in [
            "http://localhost:8080/media.mp4",
            "http://127.0.0.1/media.mp4",
            "http://127.5.0.9/media.mp4",
            "http://10.0.0.5/media.mp4",
            "http://172.16.0.5/media.mp4",
            "http://172.31.255.255/media.mp4",
            "http://192.168.1.20/media.mp4",
            "http://169.254.1.1/media.mp4",
            "http://[::1]/media.mp4",
            "http://[fe80::1]/media.mp4",
            "http://[fd12::1]/media.mp4",
            "http://servidor.local/media.mp4",
            "http://sub.localhost/media.mp4",
            "http://0.0.0.0/media.mp4",
            // Truco userinfo: el host real es el de la derecha.
            "http://example.com@127.0.0.1/media.mp4",
            "http://example.com@169.254.169.254/",
        ] {
            assert!(
                validate_http_url_with(u, false).is_err(),
                "debe bloquear: {}",
                u
            );
        }
    }

    #[test]
    fn validate_permite_privadas_con_allow_private() {
        for u in [
            "http://localhost:8080/media.mp4",
            "http://127.0.0.1/media.mp4",
            "http://192.168.1.20/media.mp4",
            "http://servidor.local/media.mp4",
        ] {
            assert!(
                validate_http_url_with(u, true).is_ok(),
                "con allow_private: {}",
                u
            );
        }
    }

    #[test]
    fn validate_publicas_no_se_confunden_con_privadas() {
        // 172.32.x está fuera de 172.16/12; 192.169.x no es privada.
        assert!(validate_http_url_with("https://172.32.0.1/v.mp4", false).is_ok());
        assert!(validate_http_url_with("https://192.169.0.1/v.mp4", false).is_ok());
        assert!(validate_http_url_with("https://8.8.8.8/v.mp4", false).is_ok());
    }

    // --- sanitize_filename ---

    #[test]
    fn sanitize_sustituye_invalidos_y_control() {
        assert_eq!(
            sanitize_filename("a<b>c:d\"e/f\\g|h?i*j"),
            "a_b_c_d_e_f_g_h_i_j"
        );
        assert_eq!(sanitize_filename("con\ttab\nsalto"), "con_tab_salto");
    }

    #[test]
    fn sanitize_quita_puntos_y_espacios_finales() {
        assert_eq!(sanitize_filename("nombre...   "), "nombre");
        assert_eq!(sanitize_filename("  nombre"), "nombre");
    }

    #[test]
    fn sanitize_nombres_reservados_windows() {
        assert_eq!(sanitize_filename("CON"), "_CON");
        assert_eq!(sanitize_filename("con.txt"), "_con.txt");
        assert_eq!(sanitize_filename("COM1"), "_COM1");
        assert_eq!(sanitize_filename("lpt9.log"), "_lpt9.log");
        assert_eq!(sanitize_filename("aux.mp3"), "_aux.mp3");
        assert_eq!(sanitize_filename("consola"), "consola");
        assert_eq!(sanitize_filename("COM10"), "COM10");
    }

    #[test]
    fn sanitize_capa_200_bytes_sin_partir_caracteres() {
        let long = "á".repeat(300);
        let out = sanitize_filename(&long);
        assert!(out.len() <= 200, "{} bytes", out.len());
        assert_eq!(out, "á".repeat(100));
    }

    // --- SHA-256 / sums ---

    #[test]
    fn parse_sums_encuentra_el_activo() {
        let content = "72dc239eb5d7706361f166198753981d5353ef2d44672d0a5034a57ce595b26d  yt-dlp\nac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5  yt-dlp.exe\n";
        assert_eq!(
            parse_sha256_sums(content, "yt-dlp.exe").as_deref(),
            Some("ac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5")
        );
        assert_eq!(
            parse_sha256_sums(content, "yt-dlp").as_deref(),
            Some("72dc239eb5d7706361f166198753981d5353ef2d44672d0a5034a57ce595b26d")
        );
        assert_eq!(parse_sha256_sums(content, "otro"), None);
    }

    #[test]
    fn verify_sha256_rechaza_un_fichero_corrupto() {
        // Fixture corrupta: el hash esperado es el del contenido bueno; al
        // voltear un byte, la verificación debe fallar ANTES de que el
        // llamador ejecute o renombre el binario.
        let dir = tempfile::Builder::new()
            .prefix("operant-sha-")
            .tempdir()
            .unwrap();
        let good = dir.path().join("good.bin");
        fs::write(&good, b"binario bueno").unwrap();
        let expected = sha256_hex_of_file(&good).unwrap();
        assert!(verify_sha256_file(&good, &expected).is_ok());

        let bad = dir.path().join("bad.bin");
        let mut bytes = b"binario bueno".to_vec();
        bytes[0] ^= 0xFF; // flip de un byte
        fs::write(&bad, &bytes).unwrap();
        let err = verify_sha256_file(&bad, &expected).unwrap_err();
        assert!(err.contains("integridad"), "{}", err);
    }
}
