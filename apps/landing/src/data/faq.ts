export const FAQ = [
  {
    q: "What happens when I save a link?",
    a: "Linklog fetches the preview, reads the page as Markdown (or YouTube captions) and keeps that text with the link. Auto-tag and lenses work from it when you run them.",
  },
  {
    q: "How does auto tagging decide?",
    a: "Each tag has a description and a threshold, 80% to start. All tags are scored in one call and only the ones that reach their threshold are applied.",
  },
  {
    q: "What is a lens?",
    a: "A question you ask about links or open tabs. The answer is yes or no, one or more of your options, or a score. It never changes your tags.",
  },
  {
    q: "Do I need the Chrome extension?",
    a: "No. The library works in any browser. The extension adds the Browser view for your open tabs in desktop Chrome.",
  },
  {
    q: "Who can see my library?",
    a: "Only you. Every library is private to its account, and the extension reads tabs on your machine after you allow it.",
  },
  {
    q: "Is it open source?",
    a: "Yes. The app, the Worker and the extension are in one public GitHub repository.",
  },
];
