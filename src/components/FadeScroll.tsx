import { useEffect, useRef, type ComponentProps } from "react";

/**
 * A vertical scroller that fades its top and bottom edge by 16px while there is more to scroll that way (FAC-581).
 * The state is two data attributes set straight on the element, so scrolling never re-renders; `scroll-fade` in
 * index.css turns them into the mask.
 */
export function FadeScroll(props: ComponentProps<"div">) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      el.toggleAttribute("data-fade-top", el.scrollTop > 1);
      el.toggleAttribute("data-fade-bottom", el.scrollHeight - el.clientHeight - el.scrollTop > 1);
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const resize = new ResizeObserver(update);
    resize.observe(el);
    const mutation = new MutationObserver(update);
    mutation.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener("scroll", update);
      resize.disconnect();
      mutation.disconnect();
    };
  }, []);
  return <div ref={ref} data-scroll-fade="" {...props} />;
}
