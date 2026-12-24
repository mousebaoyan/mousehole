// The login page, which brings whoever logs in there back to where they came from.
export function loginPath({ pathname, search }: { pathname: string; search: string }) {
  return `/login?next=${encodeURIComponent(pathname + search)}`;
}
