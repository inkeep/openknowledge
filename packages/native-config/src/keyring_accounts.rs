use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Result, Task};
use napi_derive::napi;

pub struct ListKeyringAccounts {
    service: String,
}

impl Task for ListKeyringAccounts {
    type Output = Vec<String>;
    type JsValue = Vec<String>;

    fn compute(&mut self) -> Result<Self::Output> {
        list(&self.service).map_err(napi::Error::from_reason)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi(ts_return_type = "Promise<Array<string>>")]
pub fn list_keyring_accounts(service: String) -> AsyncTask<ListKeyringAccounts> {
    AsyncTask::new(ListKeyringAccounts { service })
}

#[cfg(target_os = "macos")]
const ERR_SEC_NO_DEFAULT_KEYCHAIN: i32 = -25307;

// WARN: credential-store.ts in packages/core matches this text as NO_DEFAULT_KEYCHAIN.
#[cfg(target_os = "macos")]
const NO_DEFAULT_KEYCHAIN: &str = "A default keychain could not be found.";

#[cfg(target_os = "macos")]
fn list(service: &str) -> std::result::Result<Vec<String>, String> {
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
    use security_framework::os::macos::keychain::SecKeychain;
    use security_framework_sys::base::errSecItemNotFound;

    SecKeychain::default().map_err(|error| match error.code() {
        ERR_SEC_NO_DEFAULT_KEYCHAIN => NO_DEFAULT_KEYCHAIN.to_owned(),
        _ => error.to_string(),
    })?;
    let items = match ItemSearchOptions::new()
        .class(ItemClass::generic_password())
        .service(service)
        .load_attributes(true)
        .limit(Limit::All)
        .search()
    {
        Ok(items) => items,
        Err(error) if error.code() == errSecItemNotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    items
        .into_iter()
        .map(|item| {
            item.simplify_dict()
                .and_then(|mut attributes| attributes.remove("acct"))
                .ok_or_else(|| "Credential account attributes are unavailable".to_owned())
        })
        .collect()
}

#[cfg(not(target_os = "macos"))]
fn list(_service: &str) -> std::result::Result<Vec<String>, String> {
    Err("Keyring account enumeration is only supported on macOS".to_owned())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::list;
    use security_framework::passwords::{delete_generic_password, set_generic_password};

    struct Credentials(Vec<(String, String)>);

    impl Credentials {
        fn add(&mut self, service: &str, account: &str, secret: &[u8]) {
            set_generic_password(service, account, secret).unwrap();
            self.0.push((service.to_owned(), account.to_owned()));
        }
    }

    impl Drop for Credentials {
        fn drop(&mut self) {
            for (service, account) in &self.0 {
                delete_generic_password(service, account).unwrap();
            }
        }
    }

    #[test]
    fn lists_all_accounts_for_exact_service_without_decoding_secrets() {
        let unique = tempfile::tempdir().unwrap();
        let service = format!("openknowledge-test-{}", unique.path().display());
        let mut credentials = Credentials(Vec::new());
        assert!(list(&service).unwrap().is_empty());
        credentials.add(&service, "first", b"test-only-secret");
        credentials.add(&service, "second", &[0xff, 0xfe, 0xfd]);
        credentials.add(&format!("{service}-other"), "excluded", b"test-only-secret");
        let mut accounts = list(&service).unwrap();
        accounts.sort();
        assert_eq!(accounts, vec!["first", "second"]);
        drop(credentials);
        assert!(list(&service).unwrap().is_empty());
    }
}
