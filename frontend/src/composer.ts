/** Auto-size a chat draft by rendered (including wrapped) lines, not newline count.
 * CSS sets a 7-line cap for desktop and a 5-line cap for the mobile layout.
 * This function reads the actual computed cap so CSS and JS cannot disagree.
 */
export function resizeMessageComposer(field:HTMLTextAreaElement):void {
  const css=getComputedStyle(field);
  const maxHeight=parseFloat(css.maxHeight);
  const border=(parseFloat(css.borderTopWidth)||0)+(parseFloat(css.borderBottomWidth)||0);
  const previousScrollTop=field.scrollTop;

  // Remove the previous inline height before reading the intrinsic content height.
  // scrollHeight also accounts for soft-wrapped lines and manual line breaks.
  field.style.overflowY='hidden';
  field.style.height='auto';
  const contentHeight=field.scrollHeight+border;
  const capped=Number.isFinite(maxHeight)?Math.min(contentHeight,maxHeight):contentHeight;
  field.style.height=Math.ceil(capped)+'px';
  field.style.overflowY=contentHeight>maxHeight+0.5?'auto':'hidden';

  // Preserve scroll position when reflowing long drafts. The browser will scroll
  // the caret into view as the user types past the maximum number of lines.
  if(contentHeight>maxHeight)field.scrollTop=previousScrollTop;
}
