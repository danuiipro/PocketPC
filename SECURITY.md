# Security

PocketPC is a closed Alpha candidate for trusted private environments, not a public internet file service. Do not expose the development server directly to the internet.

Use disposable sample files during testing. The owner chooses approved folders. Authentication, session revocation and scoped sharing restrict access, but ordinary workspace files and authenticator secrets are not encrypted at rest. The private vault and offline library protect separate encrypted copies, not PC originals, earlier exports or recipient downloads. The Android companion is a debug-signed development build; Windows package hashes are integrity checks, not publisher signatures.

Report suspected security or data-loss issues privately to the project owner; do not post exploit details, credentials or private diagnostic material in a public issue. Include the candidate version, device/browser information, reproducible steps and redacted evidence. Do not share workspace keys, authenticator or recovery codes, capability links, private file paths, database contents, or personal documents. Stop testing if unauthorized access, unexpected exposure or original-file modification occurs.
