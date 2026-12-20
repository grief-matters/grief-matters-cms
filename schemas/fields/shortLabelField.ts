import { defineField } from "sanity";

/**
 * Plain-language short name for a taxonomy term, shown to visitors wherever
 * the term appears as a noun: filter buttons, resource cards and tag links.
 * Falls back to the title when empty. Page headings use Display Title instead.
 */
export default defineField({
  title: "Short Label",
  name: "shortLabel",
  type: "string",
  description:
    "Optional plain-language name shown to visitors in filter buttons, resource cards and tag links (e.g. 'Early Grief' for 'Acute'). Leave blank to use the title. Page headings use Display Title.",
  validation: (Rule) =>
    Rule.max(40).warning("Short labels should fit on a filter button."),
});
