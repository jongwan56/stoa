//! Owner-only ACLs for secret files. The descriptor is passed to CreateFileW so no handle
//! can open the temporary file under an inherited ACL before the secret is written.
use std::{
    ffi::c_void,
    fs::File,
    io,
    mem::{size_of, zeroed},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr::null_mut,
};
use windows_sys::Win32::{
    Foundation::{GENERIC_ALL, GENERIC_WRITE, INVALID_HANDLE_VALUE, LocalFree},
    Security::{
        ACCESS_ALLOWED_ACE, ACL,
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            GetSecurityInfo, SDDL_REVISION_1, SE_FILE_OBJECT,
        },
        DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetSecurityDescriptorControl,
        GetTokenInformation, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
        SE_DACL_PROTECTED, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser,
    },
    Storage::FileSystem::{
        CREATE_NEW, CreateFileW, FILE_ALL_ACCESS, FILE_ATTRIBUTE_NORMAL, READ_CONTROL,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};

struct LocalAllocation(*mut c_void);

impl Drop for LocalAllocation {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

struct CurrentSid(Vec<usize>);

impl CurrentSid {
    fn read() -> io::Result<Self> {
        unsafe {
            let mut raw = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) == 0 {
                return Err(io::Error::last_os_error());
            }
            let token = OwnedHandle::from_raw_handle(raw);
            let mut len = 0;
            GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut len);
            if len < size_of::<TOKEN_USER>() as u32 {
                return Err(io::Error::last_os_error());
            }
            // TOKEN_USER and the SID it points to remain inside this aligned allocation.
            let mut data = vec![0; (len as usize).div_ceil(size_of::<usize>())];
            if GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                data.as_mut_ptr().cast(),
                len,
                &mut len,
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(data))
        }
    }

    fn ptr(&self) -> PSID {
        unsafe { (*self.0.as_ptr().cast::<TOKEN_USER>()).User.Sid }
    }
}

pub(super) fn create(path: &Path) -> io::Result<File> {
    let sid = CurrentSid::read()?;
    unsafe {
        let mut sid_string = null_mut();
        if ConvertSidToStringSidW(sid.ptr(), &mut sid_string) == 0 {
            return Err(io::Error::last_os_error());
        }
        let _sid_allocation = LocalAllocation(sid_string.cast());
        let len = (0..).take_while(|&i| *sid_string.add(i) != 0).count();
        let sid_string = String::from_utf16_lossy(std::slice::from_raw_parts(sid_string, len));
        let sddl: Vec<_> = format!("O:{sid_string}D:P(A;;FA;;;{sid_string})\0")
            .encode_utf16()
            .collect();
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let _descriptor_allocation = LocalAllocation(descriptor);
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let path: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
        let handle = CreateFileW(
            path.as_ptr(),
            GENERIC_WRITE | READ_CONTROL,
            0,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        );
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(File::from_raw_handle(handle))
    }
}

pub(super) fn check(file: &File) -> io::Result<()> {
    let sid = CurrentSid::read()?;
    unsafe {
        let mut owner: PSID = null_mut();
        let mut acl: *mut ACL = null_mut();
        let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
        let result = GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut acl,
            null_mut(),
            &mut descriptor,
        );
        if result != 0 {
            return Err(io::Error::from_raw_os_error(result as i32));
        }
        let _descriptor = LocalAllocation(descriptor);
        let mut control = zeroed();
        let mut revision = 0;
        if GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) == 0 {
            return Err(io::Error::last_os_error());
        }
        if !owner.is_null()
            && EqualSid(owner, sid.ptr()) != 0
            && !acl.is_null()
            && control & SE_DACL_PROTECTED != 0
            && (*acl).AceCount == 1
        {
            let mut ace = null_mut();
            if GetAce(acl, 0, &mut ace) == 0 {
                return Err(io::Error::last_os_error());
            }
            let header = &*ace.cast::<windows_sys::Win32::Security::ACE_HEADER>();
            if header.AceType == 0
                && header.AceFlags == 0
                && usize::from(header.AceSize) >= size_of::<ACCESS_ALLOWED_ACE>()
            {
                let ace = &*ace.cast::<ACCESS_ALLOWED_ACE>();
                let account = std::ptr::addr_of!(ace.SidStart).cast_mut().cast();
                if matches!(ace.Mask, FILE_ALL_ACCESS | GENERIC_ALL)
                    && EqualSid(account, sid.ptr()) != 0
                {
                    return Ok(());
                }
            }
        }
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Host key file ACL must allow only its current-user owner",
        ))
    }
}
