import { NextRequest, NextResponse } from 'next/server';
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { verifyGuestCookie } from '@/lib/server/guest-session';

const ratelimit = process.env.UPSTASH_REDIS_REST_URL
  ? new Ratelimit({ redis: Redis.fromEnv(), limiter: Ratelimit.slidingWindow(10, '10 s'), analytics: true })
  : null;

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const launchMode = (process.env.STORE_LAUNCH_MODE || 'PRIVATE').toUpperCase();

  if (
    pathname.startsWith('/api/webhooks') ||
    pathname.startsWith('/api/yoco') ||
    pathname.startsWith('/api/auth/guest') ||
    pathname.includes('.') ||
    pathname.startsWith('/_next')
  ) {
    return NextResponse.next();
  }

  const isAdminRoute = pathname.startsWith('/admin') || pathname.startsWith('/api/admin');
  if (isAdminRoute && pathname !== '/admin/login') {
    return NextResponse.next();
  }

  if (launchMode === 'MAINTENANCE') {
    if (!pathname.startsWith('/admin') && !pathname.startsWith('/api/admin')) {
      return new NextResponse(
        '<!DOCTYPE html><html><head><title>Under Maintenance</title><style>body{font-family:sans-serif;background:#0a0a0a;color:#fff;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;text-align:center;}h1{color:#18A374;font-size:24px;}</style></head><body><div><h1>Scheduled Maintenance</h1><p>We are updating Grab & Go ZA. Please check back shortly.</p></div></body></html>',
        { status: 503, headers: { 'Content-Type': 'text/html' } }
      );
    }
  }

  const requestHeaders = new Headers(req.headers);

  if (launchMode === 'PRIVATE') {
    const isAuthRoute = pathname.startsWith('/api/auth');

    if (!isAdminRoute && !isAuthRoute) {
      const guestCookie = req.cookies.get('gg_guest_session')?.value;
      const isValidGuest = await verifyGuestCookie(
        guestCookie,
        process.env.STORE_SESSION_SECRET
      );

      if (!isValidGuest) {
        if (pathname.startsWith('/api/')) {
          return NextResponse.json({ error: 'Private store access required' }, { status: 401 });
        }
        if (pathname !== '/') {
          return NextResponse.redirect(new URL('/', req.url));
        }
        requestHeaders.set('x-store-access', 'gated');
      } else {
        requestHeaders.set('x-store-access', 'granted');
      }
    }
  } else {
    requestHeaders.set('x-store-access', 'granted');
  }

  if (pathname.startsWith('/api') && ratelimit) {
    const ip = req.headers.get('x-real-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0].trim() ?? '127.0.0.1';
    const { success } = await ratelimit.limit(ip);
    if (!success) {
      return NextResponse.json({ error: 'Too many requests' }, { status: 429 });
    }
  }

  return NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - api/webhooks (Yoco payment webhooks)
     * - api/cron (Vercel background cron jobs)
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     */
    '/((?!api/webhooks|api/cron|_next/static|_next/image|favicon.ico).*)',
  ],
};
