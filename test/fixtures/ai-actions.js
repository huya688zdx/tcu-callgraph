/** 助手界面上几个常用动作，写成在页面里执行的代码。 */
const allow = "document.querySelector('#aiNotice .b.edit')?.click()"; // 会改画布的入口先问一次

/** 画布上选中的对象：点「更多」里的第 i 件事。 */
export const clickJob = i => `aiSelectionQuestions.click(); document.querySelectorAll('.pop [data-job]')[${i}].click(); ${allow}`;
/** 上一条回答建议的第 i 个问题，放不下的在「另 n 个」里。 */
export const clickFollowup = i => `(() => {
  const shown = [...aiFollowups.querySelectorAll('.tx:not(.quiet)')];
  if (shown[${i}]) shown[${i}].click();
  else { aiFollowups.querySelector('.quiet').click(); document.querySelectorAll('.pop .mi')[${i} - shown.length].click(); }
  ${allow};
})()`;
/** 建议的问题全部的文字。 */
export const followupTexts = `(() => {
  const more = aiFollowups.querySelector('.quiet'), shown = [...aiFollowups.querySelectorAll('.tx:not(.quiet)')].map(el => el.textContent);
  if (!more || more.hidden) return shown;
  more.click();
  const rest = [...document.querySelectorAll('.pop .mi')].map(el => el.textContent);
  more.click();
  return [...shown, ...rest];
})()`;
/** 从对话列表里打开一个对话。 */
export const openThread = id => `aiThreads.click(); document.querySelector('.op[data-thread="${id}"]').click()`;
/** 在对话列表里删除一个对话。 */
export const removeThread = id => `aiThreads.click(); document.querySelector('.op[data-thread="${id}"]').parentElement.querySelector('.acts button:last-child').click()`;
