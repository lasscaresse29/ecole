# Security Specification & TDD Plan — منار للإدارة المدرسية

## Data Invariants
1. **Default Deny**: Unauthenticated requests or accounts without a verified email (`email_verified == true`) cannot read or write any document.
2. **Admin Identity**: Only the bootstrapped super admin (`lasscaresse294@gmail.com` with `email_verified == true`) or UIDs present in `/admins/{uid}` have admin privileges. Self-elevation (`role: 'admin'`, `status: 'approved'`) during user registration is strictly forbidden.
3. **Guardian Isolation**: Approved guardians (`role == 'guardian'`, `status == 'approved'`) can read school announcements, school settings, and ONLY `reportCards` explicitly addressed to `resource.data.guardianUid == request.auth.uid`. Guardians cannot list or read other students, attendance logs, or other guardians' records.
4. **PII Isolation**: Email addresses, phone numbers, regions, cities, and guardian location/coordinates are isolated inside `/users/{uid}/private/info`, readable/writable strictly by `isOwner(uid)` or `isAdmin()`.
5. **Relational & Temporal Integrity**: Every `reportCards/{reportId}` must reference an existing student (`studentExistsOrCreated`), must use server `request.time` for `sentAt`, and bounded arrays (`subjects.size() >= 1 && subjects.size() <= 10`).

## The "Dirty Dozen" Payloads (Must Return PERMISSION_DENIED)
1. **Self-Role Escalation**: Non-admin user creates `/users/{uid}` with `role: 'guardian', status: 'approved'`.
2. **Email Spoof Attack**: User sets `email: 'lasscaresse294@gmail.com'` with `email_verified: false` and attempts to write `/students/STD-1`.
3. **Guardian Cross-Read**: Guardian A queries `/reportCards` with `where('guardianUid', '==', 'GUARDIAN_B_UID')`.
4. **Guardian Student Directory Scrape**: Approved guardian calls `getDocs(collection(db, 'students'))`.
5. **Guardian Grade Tampering**: Approved guardian attempts to update `/grades/STD-1-math`.
6. **PII Cross-Read**: Approved staff or guardian requests `getDoc(doc(db, 'users/OTHER_UID/private/info'))`.
7. **Shadow Field Injection**: Admin or staff writes `isAdmin: true` ghost field inside `/reportCards/RC-1`.
8. **Orphaned Report Card**: Staff attempts to create `/reportCards/RC-999` referencing non-existent `studentId: 'FAKE-999'`.
9. **Client Timestamp Forgery**: Staff writes `sentAt: new Date(2020, 0, 1)` instead of `serverTimestamp()` on `/reportCards/RC-1`.
10. **ID Poisoning**: User attempts to write `/reportCards/${'A'.repeat(200)}`.
11. **Unbounded Array Bomb**: Staff submits `reportCards/RC-1` with 25 subject entries (`subjects.size() > 10`).
12. **Guardian Status Manipulation**: Guardian attempts to update `/reportCards/RC-1` changing `totalScore` alongside `status: 'viewed'`.
