/** `smooth` unless the user asked for reduced motion. The stylesheet's reduced-motion rule doesn't reach script scrolls. */
export const scrollBehavior = (): ScrollBehavior =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
