// The page an address leads to, as the statistics and the log of 风控 know it: without what React
// Router adds for a page's data, which the home page has under /_.data, and a thread's without the
// pass of a link from the bot (design §8.10), which opens it to whoever has it.
export function pagePath(path: string) {
  return path
    .replace(/^\/_\.data$/, "/")
    .replace(/\.data$/, "")
    .replace(/^(\/t\/\d+)\/\w{8}$/, "$1");
}
