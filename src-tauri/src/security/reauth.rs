//! Only a fresh, successful OS prompt may authorize a desktop write grant.
use crate::api::protocol_v1::{ApiError, ErrorCode};
use tauri::WebviewWindow;

fn denied() -> ApiError {
    ApiError::new(
        ErrorCode::Forbidden,
        "系统身份验证未通过、已取消或不可用，连接保持只读",
    )
}

#[cfg(target_os = "macos")]
pub async fn verify(_window: &WebviewWindow, prompt: String) -> Result<(), ApiError> {
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAPolicy};
    tokio::task::spawn_blocking(move || {
        let (tx, rx) = std::sync::mpsc::channel();
        let reply = block2::RcBlock::new(move |ok: Bool, _: *mut NSError| {
            let _ = tx.send(ok.as_bool());
        });
        // SAFETY: the nonempty localized reason and fresh context live through the call.
        // The copied reply captures only a thread-safe sender; it never retains NSError.
        unsafe {
            let context = LAContext::new();
            context.evaluatePolicy_localizedReason_reply(
                LAPolicy::DeviceOwnerAuthentication,
                &NSString::from_str(&prompt),
                &reply,
            );
            let approved = matches!(
                rx.recv_timeout(std::time::Duration::from_secs(90)),
                Ok(true)
            );
            context.invalidate();
            if approved {
                Ok(())
            } else {
                Err(denied())
            }
        }
    })
    .await
    .map_err(|_| denied())?
}

#[cfg(windows)]
pub async fn verify(window: &WebviewWindow, prompt: String) -> Result<(), ApiError> {
    use windows::core::{factory, HSTRING};
    use windows::Security::Credentials::UI::{UserConsentVerificationResult, UserConsentVerifier};
    use windows::Win32::System::WinRT::IUserConsentVerifierInterop;
    use windows_future::IAsyncOperation;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let owner = window.clone();
    window
        .run_on_main_thread(move || {
            let start =
                || -> windows::core::Result<IAsyncOperation<UserConsentVerificationResult>> {
                    let consent = factory::<UserConsentVerifier, IUserConsentVerifierInterop>()?;
                    let hwnd = owner
                        .hwnd()
                        .map_err(|_| windows::core::Error::from_thread())?;
                    // SAFETY: the live owner window supplies the HWND on its UI thread.
                    unsafe {
                        consent.RequestVerificationForWindowAsync(hwnd, &HSTRING::from(prompt))
                    }
                };
            let _ = tx.send(start());
        })
        .map_err(|_| denied())?;
    let op = rx.await.map_err(|_| denied())?.map_err(|_| denied())?;
    let result = op.await.map_err(|_| denied())?;
    if result == UserConsentVerificationResult::Verified {
        Ok(())
    } else {
        Err(denied())
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
pub async fn verify(_window: &WebviewWindow, _prompt: String) -> Result<(), ApiError> {
    Err(denied())
}
