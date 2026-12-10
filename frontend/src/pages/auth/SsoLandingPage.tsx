// SSO landing — where an integrating app (Embassy today) sends the browser
// after the server-to-server handshake (backend modules/auth/sso.controller.js):
//
//   Embassy -> POST /api/sso/:app            (gets st_token + redirect_url)
//   browser -> /sso/:app?token=<st_token>    (this page)
//   this    -> POST /api/sso/:app/validate   (st_token -> FMS token + user)
//   then    -> stored like a normal login, go to the role home (or ?next=).
//
// The st_token is single-use and short-lived, so a refresh of this page after
// success simply lands on the role home (already signed in); a refresh after
// an error shows the error with a link to /login.

import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams, Link } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { authApi } from '@/api/auth.api';
import { useAuth } from '@/context/AuthContext';

// Only same-app relative paths are honoured for ?next= (no open redirect).
function safeNext(raw: string | null): string {
  if (!raw) return '/';
  return raw.startsWith('/') && !raw.startsWith('//') ? raw : '/';
}

export default function SsoLandingPage() {
  const { app = '' } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { user, setSession } = useAuth();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const token = searchParams.get('token') || searchParams.get('st_token') || '';
    const next = safeNext(searchParams.get('next'));
    if (!token) {
      // Already signed in (e.g. refresh after success) -> just continue.
      if (user) { navigate(next, { replace: true }); return; }
      setError('This sign-in link is missing its token.');
      return;
    }
    let alive = true;
    authApi.ssoValidate(app, token).then((r) => {
      if (!alive) return;
      if (r.status && r.data) {
        setSession(r.data.token, r.data.user);
        navigate(next, { replace: true });
      } else {
        setError(r.msg || 'Sign-in could not be completed.');
      }
    }).catch((e: unknown) => {
      if (!alive) return;
      setError((e as { response?: { data?: { msg?: string } } })?.response?.data?.msg
        || 'Sign-in could not be completed.');
    });
    return () => { alive = false; };
    // Runs once per landing; the token is consumed on first use.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-6">
      <div className="w-full max-w-sm rounded-2xl border bg-card p-6 text-center shadow-sm">
        {error ? (
          <>
            <h1 className="text-lg font-semibold mb-2">Sign-in failed</h1>
            <p className="text-sm text-muted-foreground mb-4">{error}</p>
            <Link to="/login" className="text-sm underline">Go to login</Link>
          </>
        ) : (
          <>
            <Loader2 className="h-6 w-6 animate-spin mx-auto mb-3 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">Signing you in…</p>
          </>
        )}
      </div>
    </div>
  );
}
