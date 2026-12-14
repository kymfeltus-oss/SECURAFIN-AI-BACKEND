# FELTUS compatibility copies

These files are exact copies of the corresponding modules in the FELTUS repository. They preserve behavior for extraction and parity work; they are not yet wired into the FELTUS BASE server. Some call Supabase Auth, PostgREST, Supabase Storage, or FELTUS app registry callbacks and therefore do not provide a native standalone backend by themselves.

The original files remain in FELTUS. Run `npm run verify:extraction -- --source-root <FELTUS path>` to check source-copy identity after any deliberate adaptation; an adapted file should have its copy status changed in the manifest and receive standalone behavior tests.
