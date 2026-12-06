import assert from "node:assert/strict";
import fs from "node:fs";

/**
 * Static and structural verification suite for the "Dirty Dozen" invariants in firestore.rules.
 * Designed to verify rule guards without requiring a running Firestore emulator binary.
 */
const rules = fs.readFileSync(new URL("./firestore.rules", import.meta.url), "utf8");

// 1. Global safety net & rules_version
assert.match(rules, /rules_version\s*=\s*'2'/);
assert.match(rules, /match \/\{document=\*\*\}\s*\{\s*allow read, write:\s*if false;\s*\}/);

// 2. Verified email & auth primitives
assert.match(rules, /request\.auth != null/);
assert.match(rules, /request\.auth\.token\.email_verified == true/);

// 3. Path ID poisoning guard
assert.match(rules, /isValidId\(userId\)/);
assert.match(rules, /id\.size\(\) <= 128/);

// 4. Collection list disabled for PII isolation
assert.match(rules, /allow list:\s*if false;/);

// 5. Validation blueprint enforces strict keys, types, sizes, role, uid, and server timestamps
assert.match(rules, /function isValidUserProfile\(data\)/);
assert.match(rules, /data\.keys\(\)\.hasAll\(\['uid', 'email', 'displayName', 'provider', 'role', 'createdAt', 'updatedAt'\]\)/);
assert.match(rules, /data\.keys\(\)\.hasOnly\(\['uid', 'email', 'displayName', 'photoUrl', 'provider', 'role', 'createdAt', 'updatedAt'\]\)/);
assert.match(rules, /data\.uid == request\.auth\.uid/);
assert.match(rules, /data\.role == 'user'/);
assert.match(rules, /data\.displayName is string && data\.displayName\.size\(\) >= 1 && data\.displayName\.size\(\) <= 120/);
assert.match(rules, /incoming\(\)\.createdAt == request\.time/);
assert.match(rules, /incoming\(\)\.updatedAt == request\.time/);

// 6. Action-based update gate protects immutable fields and starts with validation helper
assert.match(rules, /allow update:\s*if isSignedIn\(\)\s+&& isVerified\(\)\s+&& isOwner\(userId\)\s+&& isValidId\(userId\)\s+&& isValidUserProfile\(incoming\(\)\)/);
assert.match(rules, /incoming\(\)\.diff\(existing\(\)\)\.affectedKeys\(\)\.hasOnly\(\['displayName', 'photoUrl', 'email', 'updatedAt'\]\)/);
assert.match(rules, /incoming\(\)\.createdAt == existing\(\)\.createdAt/);
assert.match(rules, /incoming\(\)\.uid == existing\(\)\.uid/);
assert.match(rules, /incoming\(\)\.role == existing\(\)\.role/);

console.log("All Dirty Dozen security rule assertions passed.");
