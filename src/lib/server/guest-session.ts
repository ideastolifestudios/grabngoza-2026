export interface GuestAuthConfig {
  accessCode: string;
  sessionSecret: string;
}

export function getGuestAuthConfig(
  env: Record<string, string | undefined> = process.env
): GuestAuthConfig | null {
  const accessCode = env.GUEST_ACCESS_CODE;
  const sessionSecret = env.STORE_SESSION_SECRET;
  if (!accessCode || !sessionSecret) return null;
  return { accessCode, sessionSecret };
}

export async function signGuestToken(value: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(value));
  const encodedSignature = btoa(String.fromCharCode(...new Uint8Array(signature)));
  return `${value}.${encodedSignature}`;
}

export async function verifyGuestCookie(
  token: string | undefined,
  secret: string | undefined
): Promise<boolean> {
  if (!token || !secret) return false;
  try {
    const [value, signature, ...rest] = token.split('.');
    if (!value || !signature || rest.length > 0) return false;

    const expiresAt = Number(value);
    if (!Number.isSafeInteger(expiresAt) || Date.now() > expiresAt) return false;

    const expectedToken = await signGuestToken(value, secret);
    const expectedSignature = expectedToken.slice(value.length + 1);
    if (signature.length !== expectedSignature.length) return false;

    let difference = 0;
    for (let index = 0; index < signature.length; index += 1) {
      difference |= signature.charCodeAt(index) ^ expectedSignature.charCodeAt(index);
    }
    return difference === 0;
  } catch {
    return false;
  }
}
