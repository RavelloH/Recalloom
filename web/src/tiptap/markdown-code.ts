import Code from '@tiptap/extension-code';

/** Markdown allows code inside bold, italic or a link; Tiptap's default excludes every other mark. */
export const MarkdownCode=Code.extend({excludes:''});
