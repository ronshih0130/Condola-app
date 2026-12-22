# VEN-27 · Proposal start time

* AC2/AC7. Given the seven property-local dates, when the picker opens or a
  minute passes, show only buttons whose unique instant is strictly later than
  now. Keep an exhausted day selectable in the existing muted style with
  其他時間. Apply the same rule to typed times, including DST gaps and folds.
* AC2/AC5. When sending a new proposal, check the clock again. At or after
  the start, use the existing invalid-time message and reject the write with
  HTTP 400 and `rejected_invalid`. No appointment or handoff may commit.
* AC4. Given an uncertain save, retry the unchanged request even after its
  start. Let the gateway verify identity and payload under lock. Inside the
  service transaction, roll back any fresh expired record before commit.
  A verified replay returns its original appointment without a grace period.
* AC3/AC8. Phone records retain their existing choices and confirmation.
  Whether a call can be recorded after the agreed start remains open.
