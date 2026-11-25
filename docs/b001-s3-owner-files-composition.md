# B001-S3 owner files merge composition

Source: hub `07-brand/brand-3.0-1113/screens.md` R15-OWN-FILES and the approved 「租約與合約」 frames; OWN-37-AC3, TEN-60-AC14.

The merged unit page supplies exactly one contracts entry through `OwnerUnitView.contracts`, including notification landings. The destination remains `/o/units/[unitId]/contracts`, preserving room targeting. A live paper record (including admitted legacy files) uses `OwnerPaperView`; otherwise a completed online lease uses `OwnerSignedFile3`. An applicable online voided notice uses `SignerVoidedNotice3`, without exposing voided paper history. Existing owner readers retain tenant-name privacy and unit authorization. Paper and online admission remain independent; either admitted lane can expose the destination, and both disabled or failed must stop before request input. No new copy or state transition.

Verification: additive OWN-37-AC3 composition cases in `src/server/esign/signer-ui.test.tsx`; frozen parity hashes stay unchanged and only exact approved presentation lines are removed.
