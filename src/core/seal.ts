// Seals a value with AES-256-GCM, from node:crypto. Used with the vault key
// (tokens) and with the history key (arguments, results, confirmation forms).
//
// The sealed form is: one version byte (1), a random 12-byte nonce, the
// ciphertext, and the 16-byte tag. The associated data names the row and the
// column that the value belongs to. It is not stored: open() must be given the
// same text, so a sealed value that was copied to another row does not open.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const VERSION = 1
const NONCE_BYTES = 12
const TAG_BYTES = 16

/** A sealed value that did not open: a wrong key, wrong associated data, or changed bytes. */
export class SealError extends Error {}

function checkKey(key: Buffer): void {
  if (key.length !== 32) throw new SealError('the key must be 32 bytes')
}

export function seal(key: Buffer, plaintext: Buffer | string, associatedData: string): Buffer {
  checkKey(key)
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(associatedData, 'utf8'))
  const data = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()])
  return Buffer.concat([Buffer.from([VERSION]), nonce, ciphertext, cipher.getAuthTag()])
}

export function open(key: Buffer, sealed: Buffer, associatedData: string): Buffer {
  checkKey(key)
  if (sealed.length < 1 + NONCE_BYTES + TAG_BYTES || sealed[0] !== VERSION) {
    throw new SealError('not a sealed value')
  }
  const nonce = sealed.subarray(1, 1 + NONCE_BYTES)
  const ciphertext = sealed.subarray(1 + NONCE_BYTES, sealed.length - TAG_BYTES)
  const tag = sealed.subarray(sealed.length - TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
  decipher.setAAD(Buffer.from(associatedData, 'utf8'))
  decipher.setAuthTag(tag)
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new SealError('the sealed value did not open')
  }
}

/** The associated data of the sealed columns. One place, so that sealing and opening cannot disagree. */
export const associatedData = {
  secret: (profile: string, connectionId: string, kind: string, generation: number) =>
    `secret:${profile}:${connectionId}:${kind}:${generation}`,
  flow: (profile: string, connectionId: string, stateHashHex: string) => `flow:${profile}:${connectionId}:${stateHashHex}`,
  call: (callId: string, column: 'args' | 'result' | 'confirmation') => `call:${callId}:${column}`,
}
