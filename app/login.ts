// The login page, which brings whoever logs in there back to where they came from.
export function loginPath({ pathname, search }: { pathname: string; search: string }) {
  return `/login?next=${encodeURIComponent(pathname + search)}`;
}

// The page that asks who is reading (routes/who.tsx), likewise.
export function whoPath({ pathname, search }: { pathname: string; search: string }) {
  return `/who?next=${encodeURIComponent(pathname + search)}`;
}

type Refused = { status: number; clone(): { json(): Promise<{ error: { code: string } }> } };

// Whether the API gives nothing to read until that is said.
export async function isUnsaid(res: Refused) {
  return res.status === 403 && (await res.clone().json()).error.code === "reader_unsaid";
}

// Where that is, or the home page when it isn't on this site. Read as browsers read an address,
// which drop tabs and dots from one before they follow it: "/\t/a.com" and "/.//a.com" both lead to
// a.com.
export function nextPath(request: Request) {
  const { origin, searchParams } = new URL(request.url);
  const next = URL.parse(searchParams.get("next") ?? "/", origin);
  if (next?.origin !== origin || next.pathname.startsWith("//")) return "/";
  return next.pathname + next.search;
}
