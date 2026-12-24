// FAC-638: the /admin page. The API refuses anyone else; the page also shows nothing of itself to a user who is not an
// admin, and tells an address it does not know from one still loading.
import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { ADMIN_SECTIONS, AdminPage } from "../src/components/admin/AdminPage";
import { settingsKey } from "../src/entities";

const page = (path: string, admin?: boolean) => {
  const client = new QueryClient();
  if (admin !== undefined) client.setQueryData(settingsKey, { admin });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AdminPage path={path} onNavigate={() => {}} />
    </QueryClientProvider>,
  );
};

describe("/admin", () => {
  test("an admin gets the navigation, with the open section marked", () => {
    const html = page("/admin", true);
    expect(html).toContain('<nav aria-label="Admin"');
    for (const { path, label } of ADMIN_SECTIONS) expect(html).toContain(`href="${path}"`), expect(html).toContain(label);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(page("/admin/", true)).toContain('aria-current="page"');
  });

  test("anyone else gets a page that does not exist, with no trace of the sections", () => {
    const html = page("/admin", false);
    expect(html).toContain("Page not found");
    expect(html).not.toContain("Usage and costs");
    expect(html).not.toContain("<nav");
  });

  test("so does an admin at an address without a section", () => {
    expect(page("/admin/nothing", true)).toContain("Page not found");
  });

  test("until the permission is known it shows neither", () => {
    const html = page("/admin", undefined);
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("Page not found");
    expect(html).not.toContain("<nav");
  });
});
