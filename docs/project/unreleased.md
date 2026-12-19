# Unreleased changes

- Message deletion in the transcript now offers scoped choices from a
  user turn's trash menu: delete the current version only (multi-version
  turns, with confirmation), delete the whole turn in every version, or
  delete everything after the turn (with confirmation). The assistant
  bottom toolbar also offers delete-after-this-turn. When no scope is
  chosen, the legacy single delete keeps a non-user row to itself and a
  user turn through the next independent top-level user; its turn
  boundary is fixed so hidden child and same-turn steering rows no longer
  leave an orphan tail behind.
