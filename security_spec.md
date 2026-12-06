# Firestore Security Specification

## 1. Data Invariants
1. **Owner-Only Profile Isolation**: A `UserProfile` document at `/users/{userId}` can only be read (`get`), created, or updated by the authenticated, email-verified user whose `request.auth.uid == userId`.
2. **No Blanket List Scraping**: Listing `/users` is strictly denied (`allow list: if false;`) to prevent enumeration of user PII (`email`, `uid`).
3. **Immutable Identity & Role**: `uid`, `role`, and `createdAt` are immutable after creation. Self-registration strictly enforces `role == "user"` and `uid == request.auth.uid`.
4. **Server Timestamps**: `createdAt` on create and `updatedAt` on create/update must equal `request.time`.
5. **Strict Schema & Bounds**: Every string field enforces `.size()` bounds; `uid` matches `^[a-zA-Z0-9_\-]+$`; `keys().hasOnly(...)` rejects shadow/ghost fields.
6. **Verified Email Mandate**: All reads and writes require `request.auth != null && request.auth.token.email_verified == true`.

## 2. The "Dirty Dozen" Attack Payloads
1. **Unauthenticated Read**: `get(/users/user123)` with `request.auth == null` -> `PERMISSION_DENIED`.
2. **Cross-User PII Read**: `get(/users/victimUid)` signed in as `attackerUid` -> `PERMISSION_DENIED`.
3. **Collection Enumeration**: `list(/users)` even when signed in -> `PERMISSION_DENIED`.
4. **Unverified Email Write**: `set(/users/user123, validProfile)` when `request.auth.token.email_verified == false` -> `PERMISSION_DENIED`.
5. **Identity Spoofing on Create**: `set(/users/user123, { ...validProfile, uid: "otherUid" })` -> `PERMISSION_DENIED`.
6. **Privilege Escalation on Create**: `set(/users/user123, { ...validProfile, role: "owner" })` -> `PERMISSION_DENIED`.
7. **Shadow / Ghost Field Injection**: `set(/users/user123, { ...validProfile, isAdmin: true })` -> `PERMISSION_DENIED`.
8. **Client-Forged Timestamp on Create**: `set(/users/user123, { ...validProfile, createdAt: "2020-01-01T00:00:00Z" })` -> `PERMISSION_DENIED`.
9. **Immutable Role Mutation on Update**: `update(/users/user123, { role: "admin", updatedAt: serverTimestamp() })` -> `PERMISSION_DENIED`.
10. **Immutable createdAt Mutation on Update**: `update(/users/user123, { createdAt: serverTimestamp(), updatedAt: serverTimestamp() })` -> `PERMISSION_DENIED`.
11. **Oversized String / Value Poisoning**: `update(/users/user123, { displayName: "A".repeat(500), updatedAt: serverTimestamp() })` -> `PERMISSION_DENIED`.
12. **Path ID Poisoning**: `set(/users/bad$id!with*chars, validProfile)` -> `PERMISSION_DENIED`.
