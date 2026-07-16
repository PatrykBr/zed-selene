use zed_extension_api::{
    self as zed, DownloadedFileType, GithubReleaseAsset, GithubReleaseOptions,
    LanguageServerId, LanguageServerInstallationStatus, Os, Result,
};

const SERVER_ID: &str = "selene";
const TOOL_NAME: &str = "selene";
const TOOL_REPOSITORY: &str = "Kampfkarren/selene";
const INSTALL_DIRECTORY: &str = "selene-managed";
const SERVER_SOURCE: &str = include_str!("../server/selene-lsp.js");

struct SeleneExtension;

impl zed::Extension for SeleneExtension {
    fn new() -> Self {
        Self
    }

    fn language_server_command(
        &mut self,
        language_server_id: &LanguageServerId,
        worktree: &zed::Worktree,
    ) -> Result<zed::Command> {
        if language_server_id.as_ref() != SERVER_ID {
            return Err(format!("unknown language server: {language_server_id:?}"));
        }

        let selene = match worktree.which(TOOL_NAME) {
            Some(path) => path,
            None => install_selene(language_server_id)?,
        };

        let mut env = worktree.shell_env();
        env.push(("SELENE_BIN".to_string(), selene));
        env.push(("SELENE_WORKTREE".to_string(), worktree.root_path()));

        Ok(zed::Command {
            command: zed::node_binary_path()?,
            args: vec!["-e".to_string(), format!("{SERVER_SOURCE}\nstart();")],
            env,
        })
    }
}

fn install_selene(language_server_id: &LanguageServerId) -> Result<String> {
    let (os, _) = zed::current_platform();
    let binary_path = format!("{INSTALL_DIRECTORY}/{}", binary_name(os));

    if is_file(&binary_path) {
        return Ok(binary_path);
    }

    prepare_install_directory(language_server_id)?;

    set_status(
        language_server_id,
        LanguageServerInstallationStatus::CheckingForUpdate,
    );

    let release = zed::latest_github_release(
        TOOL_REPOSITORY,
        GithubReleaseOptions {
            require_assets: true,
            pre_release: false,
        },
    )
    .map_err(|error| fail(
        language_server_id,
        format!("failed to find the latest Selene release: {error}"),
    ))?;

    let asset = select_asset(&release.assets, os).ok_or_else(|| {
        fail(
            language_server_id,
            format!(
                "Selene {} has no supported {} archive. Install 'selene' on PATH instead.",
                release.version,
                platform_name(os),
            ),
        )
    })?;

    set_status(
        language_server_id,
        LanguageServerInstallationStatus::Downloading,
    );

    zed::download_file(
        &asset.download_url,
        INSTALL_DIRECTORY,
        DownloadedFileType::Zip,
    )
    .map_err(|error| fail(
        language_server_id,
        format!("failed to download Selene {}: {error}", release.version),
    ))?;

    if !matches!(os, Os::Windows) {
        zed::make_file_executable(&binary_path).map_err(|error| fail(
            language_server_id,
            format!("failed to make Selene executable: {error}"),
        ))?;
    }

    if !is_file(&binary_path) {
        return Err(fail(
            language_server_id,
            format!("Selene was downloaded, but '{binary_path}' was not found"),
        ));
    }

    set_status(language_server_id, LanguageServerInstallationStatus::None);
    Ok(binary_path)
}

fn select_asset(assets: &[GithubReleaseAsset], os: Os) -> Option<&GithubReleaseAsset> {
    let suffix = format!("-{}.zip", platform_slug(os));

    assets.iter().find(|asset| {
        let name = asset.name.to_ascii_lowercase();
        name.starts_with("selene-")
            && !name.starts_with("selene-light-")
            && name.ends_with(&suffix)
    })
}

fn prepare_install_directory(language_server_id: &LanguageServerId) -> Result<()> {
    if std::fs::metadata(INSTALL_DIRECTORY).is_ok() {
        std::fs::remove_dir_all(INSTALL_DIRECTORY).map_err(|error| fail(
            language_server_id,
            format!("failed to clear '{INSTALL_DIRECTORY}': {error}"),
        ))?;
    }

    std::fs::create_dir_all(INSTALL_DIRECTORY).map_err(|error| fail(
        language_server_id,
        format!("failed to create '{INSTALL_DIRECTORY}': {error}"),
    ))
}

fn binary_name(os: Os) -> &'static str {
    match os {
        Os::Windows => "selene.exe",
        Os::Linux | Os::Mac => "selene",
    }
}

fn platform_slug(os: Os) -> &'static str {
    match os {
        Os::Windows => "windows",
        Os::Linux => "linux",
        Os::Mac => "macos",
    }
}

fn platform_name(os: Os) -> &'static str {
    match os {
        Os::Windows => "Windows",
        Os::Linux => "Linux",
        Os::Mac => "macOS",
    }
}

fn is_file(path: &str) -> bool {
    std::fs::metadata(path).is_ok_and(|metadata| metadata.is_file())
}

fn set_status(
    language_server_id: &LanguageServerId,
    status: LanguageServerInstallationStatus,
) {
    zed::set_language_server_installation_status(language_server_id, &status);
}

fn fail(language_server_id: &LanguageServerId, message: String) -> String {
    set_status(
        language_server_id,
        LanguageServerInstallationStatus::Failed(message.clone()),
    );
    message
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset(name: &str) -> GithubReleaseAsset {
        GithubReleaseAsset {
            name: name.to_string(),
            download_url: String::new(),
        }
    }

    #[test]
    fn selects_full_platform_archive() {
        let assets = vec![
            asset("selene-light-0.31.0-linux.zip"),
            asset("selene-0.31.0-windows.zip"),
            asset("selene-0.31.0-linux.zip"),
        ];

        assert_eq!(
            select_asset(&assets, Os::Linux).map(|asset| asset.name.as_str()),
            Some("selene-0.31.0-linux.zip"),
        );
    }

    #[test]
    fn rejects_light_and_wrong_platform_archives() {
        let assets = vec![
            asset("selene-light-0.31.0-linux.zip"),
            asset("selene-0.31.0-windows.zip"),
        ];

        assert!(select_asset(&assets, Os::Linux).is_none());
    }
}

zed::register_extension!(SeleneExtension);
