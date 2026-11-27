//! Windows user-bound encryption for the credential fallback file.
use std::io;

#[cfg(windows)]
mod platform {
    use std::{io, ptr, slice};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };

    pub fn transform(bytes: &[u8], encrypt: bool) -> io::Result<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: u32::try_from(bytes.len()).map_err(|_| io::Error::other("凭据数据过大"))?,
            pbData: bytes.as_ptr().cast_mut(),
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };
        // DPAPI reads the input and allocates the returned blob with LocalAlloc.
        unsafe {
            let succeeded = if encrypt {
                CryptProtectData(
                    &input,
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    ptr::null_mut(),
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            };
            if succeeded == 0 {
                return Err(io::Error::last_os_error());
            }
            if output.pbData.is_null() {
                return Ok(Vec::new());
            }
            let result = slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
            LocalFree(output.pbData.cast());
            Ok(result)
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use std::io;

    pub fn transform(_: &[u8], _: bool) -> io::Result<Vec<u8>> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "当前平台不支持本地凭据加密",
        ))
    }
}

pub fn encrypt(bytes: &[u8]) -> io::Result<Vec<u8>> {
    platform::transform(bytes, true)
}

pub fn decrypt(bytes: &[u8]) -> io::Result<Vec<u8>> {
    platform::transform(bytes, false)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn fallback_bytes_are_protected_and_require_integrity() {
        let input = b"synthetic credential for the DPAPI unit test";
        let mut sealed = encrypt(input).unwrap();
        assert!(!sealed.windows(input.len()).any(|chunk| chunk == input));
        assert_eq!(decrypt(&sealed).unwrap(), input);
        let last = sealed.last_mut().unwrap();
        *last ^= 1;
        assert!(decrypt(&sealed).is_err());
    }
}
