'use client';

import type { MouseEvent } from 'react';

export default function AdminSignOutLink() {
  const handleSignOut = async (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    await fetch('/api/auth/session', { method: 'DELETE' });
    window.location.href = '/admin/login';
  };

  return (
    <a
      href="/api/auth/session"
      onClick={handleSignOut}
      className="text-[10px] font-mono tracking-[2px] uppercase text-[#444] hover:text-[#888]"
    >
      Sign out
    </a>
  );
}
