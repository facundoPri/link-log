// FAC-177: the frame of the operations web. The server decides who gets to it (tests/ops-access.test.ts); the page says who
// is signed in, and tells an address it does not know from one still loading.
import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { sessionKey } from "../src/ops/api";
import { OPS_SECTIONS, OpsPage } from "../src/ops/OpsPage";

const page = (path: string, signedIn = true) => {
  const client = new QueryClient();
  if (signedIn) client.setQueryData(sessionKey, { operator: "operator@example.test", publicRepo: null });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <OpsPage path={path} onNavigate={() => {}} />
    </QueryClientProvider>,
  );
};

describe("the operations web", () => {
  test("shows who is signed in, the way out and the navigation, with the open section marked", () => {
    const html = page("/");
    expect(html).toContain("operator@example.test");
    expect(html).toContain('href="/cdn-cgi/access/logout"');
    expect(html).toContain('<nav aria-label="Operations"');
    expect(OPS_SECTIONS.map((s) => [s.path, s.label])).toEqual([["/", "Usage and costs"], ["/feedback", "Feedback"], ["/alerts", "Alerts"]]);
    for (const { path, label } of OPS_SECTIONS) expect(html).toContain(`href="${path}"`), expect(html).toContain(label);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(page("/feedback/")).toContain('aria-current="page"');
  });

  test("says that an address without a section does not exist", () => {
    for (const path of ["/nothing", "/admin", "/settings"]) expect(page(path)).toContain("Page not found");
  });

  test("until the server says who it is, shows nothing", () => {
    const html = page("/", false);
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("<nav");
  });
});
