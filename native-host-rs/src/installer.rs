use std::fs;
use std::path::{Path, PathBuf};

pub const HOST_NAME: &str = "com.operant.native_host";
pub const EXTENSION_ID: &str = "ojipilmpchlgciidajpcgjkmfpghccjk";
pub const GECKO_ID: &str = "operant@operant.dev";

fn manifest_file(dir: &Path) -> PathBuf {
    dir.join(format!("{}.json", HOST_NAME))
}

/// Rutas donde los navegadores buscan el manifest del host, por plataforma.
///
/// Unix (MAJOR): el manifest debe ir a los directorios REALES de cada
/// navegador, uno por navegador — antes solo se escribía en
/// `~/.config/operant/`, que ningún navegador lee, así que en Linux/macOS el
/// host quedaba instalado «en papel» pero el navegador nunca lo encontraba.
///
/// Windows: comportamiento histórico intacto — un único manifest en
/// `%LOCALAPPDATA%\Operant\` referenciado desde el registro HKCU.
#[allow(clippy::redundant_closure)] // &PathBuf no coercion a &Path como fn ptr en map
pub fn get_manifest_paths() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let base = std::env::var("LOCALAPPDATA")
            .ok()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| crate::tools::home_dir().join("AppData").join("Local"));
        vec![base.join("Operant").join(manifest_file(&PathBuf::new()))]
    }
    #[cfg(target_os = "macos")]
    {
        let base = crate::tools::home_dir()
            .join("Library")
            .join("Application Support");
        let dirs = [
            base.join("Google")
                .join("Chrome")
                .join("NativeMessagingHosts"),
            base.join("Chromium").join("NativeMessagingHosts"),
            base.join("Microsoft Edge").join("NativeMessagingHosts"),
            base.join("BraveSoftware")
                .join("Brave-Browser")
                .join("NativeMessagingHosts"),
            base.join("Mozilla").join("NativeMessagingHosts"),
        ];
        dirs.iter().map(|d| manifest_file(d)).collect()
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let home = crate::tools::home_dir();
        let dirs = [
            home.join(".config")
                .join("google-chrome")
                .join("NativeMessagingHosts"),
            home.join(".config")
                .join("chromium")
                .join("NativeMessagingHosts"),
            home.join(".config")
                .join("microsoft-edge")
                .join("NativeMessagingHosts"),
            home.join(".config")
                .join("BraveSoftware")
                .join("Brave-Browser")
                .join("NativeMessagingHosts"),
            home.join(".mozilla").join("native-messaging-hosts"),
        ];
        dirs.iter().map(|d| manifest_file(d)).collect()
    }
}

pub fn install(interactive: bool) -> Result<(), String> {
    let exe_path = std::env::current_exe()
        .map_err(|e| format!("No se pudo obtener la ruta del ejecutable: {}", e))?;
    let manifest_paths = get_manifest_paths();

    let manifest_content = serde_json::json!({
        "name": HOST_NAME,
        "description": "Operant Native Host (yt-dlp/ffmpeg engine)",
        "path": exe_path.to_string_lossy(),
        "type": "stdio",
        "allowed_origins": [
            format!("chrome-extension://{}/", EXTENSION_ID)
        ],
        "allowed_extensions": [
            GECKO_ID
        ]
    });

    let json_str = serde_json::to_string_pretty(&manifest_content)
        .map_err(|e| format!("Error generando JSON del manifest: {}", e))?;

    // Se escriben TODOS los manifests (un directorio por navegador). Un fallo
    // al escribir uno no debe impedir el resto: se propaga el primer error
    // tras intentarlo todo, para que el usuario sepa que algo quedó a medias.
    let mut first_err: Option<String> = None;
    for manifest_path in &manifest_paths {
        if let Some(parent) = manifest_path.parent() {
            if let Err(e) = fs::create_dir_all(parent) {
                if first_err.is_none() {
                    first_err = Some(format!(
                        "Error creando carpeta del manifest {:?}: {}",
                        parent, e
                    ));
                }
                continue;
            }
        }
        if let Err(e) = fs::write(manifest_path, &json_str) {
            if first_err.is_none() {
                first_err = Some(format!(
                    "Error escribiendo archivo manifest en {:?}: {}",
                    manifest_path, e
                ));
            }
        }
    }
    if let Some(e) = first_err {
        return Err(e);
    }

    #[cfg(windows)]
    {
        use winreg::enums::*;
        use winreg::RegKey;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let targets = [
            format!(r"Software\Google\Chrome\NativeMessagingHosts\{}", HOST_NAME),
            format!(
                r"Software\Microsoft\Edge\NativeMessagingHosts\{}",
                HOST_NAME
            ),
            format!(r"Software\Mozilla\NativeMessagingHosts\{}", HOST_NAME),
        ];

        let manifest_str = manifest_paths[0].to_string_lossy().to_string();

        for subkey_path in &targets {
            let (key, _) = hkcu
                .create_subkey(subkey_path)
                .map_err(|e| format!("Error creando clave de registro {}: {}", subkey_path, e))?;
            key.set_value("", &manifest_str).map_err(|e| {
                format!("Error escribiendo valor en registro {}: {}", subkey_path, e)
            })?;
        }
    }

    println!("[OK] Operant Host instalado con éxito.");
    println!("     Ejecutable: {:?}", exe_path);
    for p in &manifest_paths {
        println!("     Manifest:   {:?}", p);
    }

    if interactive {
        show_message_box(
            "Operant Companion",
            &format!(
                "¡Operant Host se ha instalado y vinculado correctamente!\n\n\
                 Navegadores soportados: Chrome, Chromium, Edge, Brave y Firefox.\n\
                 ID de Extensión: {}\n\n\
                 Ya puedes volver a tu navegador.",
                EXTENSION_ID
            ),
            false,
        );
    }

    Ok(())
}

pub fn uninstall(interactive: bool) -> Result<(), String> {
    for manifest_path in get_manifest_paths() {
        if manifest_path.exists() {
            let _ = fs::remove_file(&manifest_path);
        }
    }

    #[cfg(windows)]
    {
        use winreg::enums::*;
        use winreg::RegKey;

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let targets = [
            format!(r"Software\Google\Chrome\NativeMessagingHosts\{}", HOST_NAME),
            format!(
                r"Software\Microsoft\Edge\NativeMessagingHosts\{}",
                HOST_NAME
            ),
            format!(r"Software\Mozilla\NativeMessagingHosts\{}", HOST_NAME),
        ];

        for subkey_path in &targets {
            let _ = hkcu.delete_subkey(subkey_path);
        }
    }

    println!("[OK] Operant Host desinstalado con éxito.");

    if interactive {
        show_message_box(
            "Operant Companion",
            "Operant Host se ha desinstalado de tu sistema.",
            false,
        );
    }

    Ok(())
}

pub fn show_message_box(title: &str, message: &str, is_error: bool) {
    #[cfg(windows)]
    {
        use std::os::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            MessageBoxW, MB_ICONERROR, MB_ICONINFORMATION, MB_OK,
        };

        let title_w: Vec<u16> = OsStr::new(title).encode_wide().chain(Some(0)).collect();
        let msg_w: Vec<u16> = OsStr::new(message).encode_wide().chain(Some(0)).collect();
        let flags = MB_OK
            | if is_error {
                MB_ICONERROR
            } else {
                MB_ICONINFORMATION
            };

        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                msg_w.as_ptr(),
                title_w.as_ptr(),
                flags,
            );
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (title, message, is_error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rutas_de_manifest_por_plataforma() {
        let paths = get_manifest_paths();
        assert!(!paths.is_empty());
        for p in &paths {
            assert!(p.ends_with("com.operant.native_host.json"), "{:?}", p);
        }
        #[cfg(windows)]
        assert_eq!(paths.len(), 1, "en Windows sigue habiendo un solo manifest");
        #[cfg(not(windows))]
        assert!(paths.len() >= 5, "un manifest por navegador: {:?}", paths);
    }
}
