// The login page, which brings whoever logs in there back to where they came from.
export function loginPath({ pathname, search }: { pathname: string; search: string }) {
  return `/login?next=${encodeURIComponent(pathname + search)}`;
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
