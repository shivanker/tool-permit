// The policy version of a profile.
//
// "Policy" is everything that decides whether a call may run: agents, grants,
// rules and connections. Every change to one of them must call
// bumpPolicyVersion() in the same transaction. That updates the profile's
// row, and so takes a lock on it. The claim of a call locks the same row
// (FOR SHARE) before it reads the policy. So a change either commits before
// the claim reads, or waits until the claim has committed: a claim never
// reads half of a change. See docs/design.md, "The rechecks at the claim".

import type { Client } from '../db.ts'

export async function bumpPolicyVersion(client: Client, profile: string): Promise<void> {
  const result = await client.query('UPDATE profiles SET policy_version = policy_version + 1 WHERE name = $1', [profile])
  if (result.rowCount !== 1) throw new Error('no such profile')
}
