/**
 * Which account a new sponsor should be linked to.
 *
 * A sponsor only gets a `/partners` page if `affiliates.user_id` points at a
 * real account, and the create form has two email boxes that look like they
 * might do that: the contact email, which statements are sent to, and the
 * login, which is the account. Leaving the login blank is the default and
 * arguably the right default — a sponsor can be created before they have ever
 * signed up — but it used to fail silently, so a sponsor existed and their
 * dashboard did not.
 *
 * The rule here: the address the operator typed in the login box is a request,
 * and a miss is an error worth showing them. The contact email is a hint, so a
 * miss just leaves the sponsor unlinked.
 */

export interface LinkCandidate {
  /** Address to look up in `users`. Trimmed, original case kept. */
  email: string
  /** True when the operator typed this in the login box rather than it being inferred. */
  explicit: boolean
}

export function linkCandidate(userEmail: unknown, contactEmail: unknown): LinkCandidate | null {
  const explicit = typeof userEmail === 'string' ? userEmail.trim() : ''
  if (explicit) return { email: explicit, explicit: true }

  const contact = typeof contactEmail === 'string' ? contactEmail.trim() : ''
  if (contact) return { email: contact, explicit: false }

  return null
}
