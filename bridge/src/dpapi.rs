//! OS-level secret wrapping for the Master Station's Ed25519 private key.
//! On Windows, uses native `CryptProtectData` / `CryptUnprotectData` (DPAPI, current user scope)
//! so copying `rasava-local.sqlite` off disk cannot clone a paired Master Station.

const DPAPI_PREFIX: &str = "dpapi:v1:";

#[cfg(target_os = "windows")]
mod win {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use std::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    const ENTROPY: &[u8] = b"rasava:master-key:v1";

    pub fn protect(plaintext: &str) -> Result<String, String> {
        let mut input = plaintext.as_bytes().to_vec();
        let mut entropy = ENTROPY.to_vec();
        let in_blob = DataBlob {
            cb_data: input.len() as u32,
            pb_data: input.as_mut_ptr(),
        };
        let entropy_blob = DataBlob {
            cb_data: entropy.len() as u32,
            pb_data: entropy.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };

        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                ptr::null(),
                &entropy_blob,
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return Err("DPAPI CryptProtectData failed".to_string());
        }
        let slice = unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
        let encoded = STANDARD.encode(slice);
        unsafe {
            let _ = LocalFree(out_blob.pb_data as *mut c_void);
        }
        Ok(format!("{}{encoded}", super::DPAPI_PREFIX))
    }

    pub fn unprotect(stored: &str) -> Result<String, String> {
        let Some(b64) = stored.strip_prefix(super::DPAPI_PREFIX) else {
            return Ok(stored.to_string());
        };
        let mut cipher = STANDARD
            .decode(b64)
            .map_err(|e| format!("Invalid DPAPI base64 payload: {e}"))?;
        let mut entropy = ENTROPY.to_vec();
        let in_blob = DataBlob {
            cb_data: cipher.len() as u32,
            pb_data: cipher.as_mut_ptr(),
        };
        let entropy_blob = DataBlob {
            cb_data: entropy.len() as u32,
            pb_data: entropy.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };

        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                ptr::null_mut(),
                &entropy_blob,
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return Err("DPAPI CryptUnprotectData failed".to_string());
        }
        let slice = unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
        let text = String::from_utf8(slice.to_vec())
            .map_err(|e| format!("Invalid UTF-8 from DPAPI: {e}"))?;
        unsafe {
            let _ = LocalFree(out_blob.pb_data as *mut c_void);
        }
        Ok(text)
    }
}

pub fn protect_secret(plaintext: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        if plaintext.starts_with(DPAPI_PREFIX) {
            return plaintext.to_string();
        }
        win::protect(plaintext).unwrap_or_else(|e| {
            tracing::warn!("DPAPI protect failed, falling back to plain storage: {e}");
            plaintext.to_string()
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        plaintext.to_string()
    }
}

pub fn unprotect_secret(stored: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        win::unprotect(stored).unwrap_or_else(|e| {
            tracing::warn!("DPAPI unprotect failed: {e}");
            String::new()
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        stored.strip_prefix(DPAPI_PREFIX).unwrap_or(stored).to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_round_trips_device_private_key() {
        let sample = "dGVzdC1lZDI1NTE5LXByaXZhdGUta2V5LTMydi1ieXRl";
        let wrapped = protect_secret(sample);
        #[cfg(target_os = "windows")]
        assert!(wrapped.starts_with(DPAPI_PREFIX));
        assert_eq!(unprotect_secret(&wrapped), sample);
    }
}
