/**
 * 画布、源码和 Git 接口的报错以中文写成，MCP 与界面共用。助手用日文或英文对话时，
 * 在工具返回处按这张表换成对应语言；表中没有的文本原样保留，不会丢失信息。
 * 第四列是原因代码，界面据此区分重名、找不到、不在画布上等情况，不必辨认文字。
 */
const rows = [
  // 标签
  ['标签 preset 必须是 task / call / conn / free', 'preset には task / call / conn / free のいずれかを指定してください', 'preset must be task, call, conn or free'],
  ['{a} 标签的 {b} 由预设决定，请省略自定义配色', '{a} ラベルの {b} はプリセットで決まるため、配色指定は省略してください', 'The {b} of a {a} label comes from its preset. Omit custom colours'],
  ['标签文字最多 {n} 字', 'ラベルの文字は {n} 文字までです', 'Label text is limited to {n} characters'],
  ['标签依据最多 {n} 字', 'ラベルの根拠は {n} 文字までです', 'A label note is limited to {n} characters'],
  ['TASK 标签需要非空文字', 'TASK ラベルには文字が必要です', 'A TASK label needs text'],
  ['自由框标签需要非空文字', '自由ラベルには文字が必要です', 'A free label needs text'],
  ['调用顺序须为正整数 order 或 コール順N 文字，两者并用时须一致', '呼び出し順は正の整数 order か「コール順N」で指定し、両方使う場合は一致させてください', 'Give the call order as a positive integer order or as コール順N text. If both are given they must agree'],
  ['{a} 的 {b} 重复', '{a} の {b} が重複しています', '{b} is used twice for {a}'],
  ['{a} 的 {b} 已用于 {c}', '{a} の {b} は {c} で使用済みです', '{b} of {a} is already used on {c}'],
  ['items 需要 1–200 条标签，merge 必须是布尔值', 'items には 1–200 件のラベルを指定し、merge は真偽値にしてください', 'items needs 1–200 labels and merge must be a boolean'],
  ['找不到实际连线：{a}', '実際の線が見つかりません：{a}', 'No such edge: {a}', 'notFound'],
  ['同一连线不得重复提交 {a} 标签：{b}', '同じ線に {a} ラベルを重複して指定できません：{b}', 'The same edge was given two {a} labels: {b}'],
  ['一条连线最多 {n} 条标签：{a}', '1 本の線に付けられるラベルは {n} 件までです：{a}', 'An edge can hold at most {n} labels: {a}'],
  ['当前处于比较视图（只读），退出比较后才能写入标签', '比較ビューは読み取り専用です。比較を終了してからラベルを付けてください', 'The comparison view is read-only. Leave it before writing labels', 'comparison'],
  ['源码已刷新，请重新检测标签', 'ソースが更新されました。ラベルを検出し直してください', 'The source was refreshed. Detect the labels again'],
  // 源码与快照
  ['查询快照已失效，请重新调用 cg_changes', '変更のスナップショットは期限切れです。get_git_changes で取得し直してください', 'The change snapshot expired. Call get_git_changes again'],
  ['Git 选择范围无效', 'Git の選択範囲が無効です', 'Invalid Git selection'],
  ['excludeCommits 需要提交引用数组', 'excludeCommits にはコミット参照の配列を指定してください', 'excludeCommits must be an array of commit refs'],
  ['selectedFiles 需要非空的工程相对文件路径数组', 'selectedFiles にはプロジェクト相対パスを 1 件以上指定してください', 'selectedFiles needs a nonempty array of project-relative paths'],
  ['没有可供排除的提交', '除外できるコミットがありません', 'There are no commits to exclude'],
  ['排除的提交必须位于所选区间的第一父提交链内，起点提交不在区间内', '除外するコミットは開始点を除いた範囲の第一親系列から選んでください', 'Select exclusions on the first-parent chain within the range, excluding the base commit'],
  ['排除提交 {a} 时改动重叠，请缩小区间或按文件选择：{b}', 'コミット {a} の除外時に変更が競合しました。範囲を狭めるかファイルを選んでください：{b}', 'Changes overlap when excluding {a}. Narrow the range or choose files instead: {b}'],
  ['Git 基准或目标引用无效', 'Git の基準または対象リビジョンが無効です', 'Invalid base or target Git revision'],
  ['指定的 Git 引用与当前比较快照不符', '指定した Git 参照が現在の比較と一致しません', 'The Git refs do not match the current comparison'],
  ['Git 源码变更查询需要打开 C 工程', 'Git の変更を調べるには C プロジェクトを開いてください', 'Open a C project to query Git changes'],
  ['工程或访问权限已改变', 'プロジェクトまたはアクセス権限が変わりました。もう一度実行してください', 'The project or access rights changed. Try again'],
  ['较新的 Git 查询已开始，请使用最新查询的快照', '新しい Git 照会が始まっています。最新の結果を使ってください', 'A newer Git query has started. Use its snapshot'],
  ['当前工程不在 Git 工作区中', 'このプロジェクトは Git の作業ツリーにありません。関数名やキーワードで検索してください', 'The project is not inside a Git working tree. Search by function name or keyword instead'],
  ['当前 Git 工作区没有未提交的 C/H 代码改动', 'Git の作業ツリーに未コミットの C/H の変更はありません', 'The Git working tree has no uncommitted C/H changes'],
  ['Git 命令超时（{a}', 'Git コマンドがタイムアウトしました（{a}', 'A Git command timed out ({a}'],
  ['version 仅在比较模式下可选 before 或 after', 'version（before / after）は比較中だけ指定できます', 'version (before or after) is only valid during a comparison', 'comparison'],
  ['源码文件必须位于当前工程或对照目录内', 'ソースは現在のプロジェクトまたは比較対象の中にある必要があります', 'The source file must be inside the project or a compared directory'],
  ['请传函数 id，或同时传 file、startLine、endLine', '関数 id、または file・startLine・endLine を指定してください', 'Pass a function id, or file with startLine and endLine'],
  ['无法找到函数源码：{a}', '関数のソースが見つかりません：{a}', 'No source found for {a}', 'notFound'],
  ['行范围需要 1 起始的整数，且 endLine 不小于 startLine', '行は 1 以上の整数で、endLine は startLine 以上にしてください', 'Lines are integers from 1, and endLine must not be before startLine'],
  ['只允许读取当前工程内已索引的源码相对路径', '読めるのは索引済みソースの相対パスだけです。find_symbols でパスを確認してください', 'Only relative paths of indexed source files can be read. Check the path with find_symbols', 'notFound'],
  ['比较快照中没有此文件的源码', '比較スナップショットにこのファイルのソースはありません', 'The comparison snapshot has no source for this file', 'notFound'],
  ['{a} 含无效的 {b} 字节，请核对原文件编码', '{a} に {b} として無効なバイトがあります。文字コードを確認してください', '{a} contains bytes that are not valid {b}. Check the file encoding'],
  ['起始行超出源码文件范围', '開始行がファイルの行数を超えています', 'startLine is past the end of the file', 'notFound'],
  ['工程已切换，请重新调用', 'プロジェクトが切り替わりました。もう一度実行してください', 'The project was switched. Call again'],
  ['read_source 需要提供 file（按行读取）或 query（全文检索）', 'read_source には file（行指定）か query（全文検索）が必要です', 'read_source needs file (read lines) or query (full-text search)'],
  ['请提供函数名 name 或批量 names 列表', '関数名 name または names の一覧を指定してください', 'Pass a function name or a names list'],
  ['源码编码须为 auto、cp932 或 utf-8', 'encoding は auto・cp932・utf-8 のいずれかです', 'encoding must be auto, cp932 or utf-8'],
  // 找不到与重名
  ['函数名在多个路径下重名，请指定完整「文件::函数名」或先按目录过滤', '同名の関数が複数あります。完全な「ファイル::関数名」を指定するかディレクトリで絞り込んでください', 'Several functions share this name. Pass the full file::function id or filter by directory', 'ambiguous'],
  ['函数名重名，请改用候选中的完整「文件::函数名」', '同名の関数があります。候補の「ファイル::関数名」を指定してください', 'The function name is ambiguous. Use a full file::function id from the candidates', 'ambiguous'],
  ['未找到指定函数，请用 find_symbols 按关键词查找', '関数が見つかりません。find_symbols でキーワード検索してください', 'Function not found. Search with find_symbols', 'notFound'],
  ['未找到函数：{a}', '関数が見つかりません：{a}。find_symbols で検索してください', 'Function not found: {a}. Search with find_symbols', 'notFound'],
  ['{a} 在扫描后改过，当前文件里找不到 {b}。请重新加载工程后再查', '{a} はスキャン後に変更され、現在のファイルに {b} が見つかりません。プロジェクトを再読み込みしてください', '{a} changed after the scan and {b} is no longer in the file. Reload the project and try again', 'notFound'],
  ['未匹配到可加入画布的函数，请用 find_symbols 查找正确的名称', '追加できる関数が見つかりません。find_symbols で正しい名前を確認してください', 'No matching function to add. Look up the exact name with find_symbols', 'notFound'],
  ['分组符号无法确定：{a}', 'グループの関数・変数を特定できません：{a}', 'Could not resolve the symbols of group {a}'],
  // 组图
  ['首次按 Git 快照组图请使用 replace 打开比较', 'Git スナップショットで最初に図を作るときは mode:"replace" で比較を開いてください', 'Use mode:"replace" to open a comparison from a Git snapshot'],
  ['该 Git 快照没有源码变更', 'この Git スナップショットにソースの変更はありません', 'This Git snapshot has no source changes'],
  ['{a} 必须是函数或变量 ID 数组', '{a} には関数または変数の ID を配列で指定してください', '{a} must be an array of function or variable ids'],
  ['mode 必须是 replace 或 add', 'mode は replace か add です', 'mode must be replace or add'],
  ['每次提交 1–80 个函数，请筛选核心调用链', '一度に追加できる関数は 1–80 個です。主要な呼び出しに絞ってください', 'Submit 1–80 functions at a time. Keep the core call chain'],
  ['up 和 down 必须是 0–5 的整数', 'up と down は 0–5 の整数です', 'up and down must be integers from 0 to 5'],
  ['reason 必须是最多 240 字的文字', 'reason は 240 文字以内で指定してください', 'reason is limited to 240 characters'],
  ['以下 ID 无效、类型不符、为外部节点或已隐藏：{a}', '次の ID は無効、種類違い、外部、または非表示です：{a}', 'These ids are invalid, of the wrong kind, external or hidden: {a}'],
  ['入口过多，请按版本分页选链，分批传 functionIds 和 changedFunctionIds: []', '入口が多すぎます。関数を分けて追加してください', 'Too many entry points. Add the functions in smaller batches'],
  ['入口路径包含已隐藏或无效的函数：{a}', '入口からの経路に非表示または無効な関数があります：{a}', 'The entry path contains a hidden or invalid function: {a}'],
  ['入口路径包含已隐藏的调用线：{a}', '入口からの経路に非表示の線があります：{a}', 'The entry path contains a hidden edge: {a}'],
  ['入口路径与变更关系涉及超过 80 个函数，请分批选链，显式传 changedFunctionIds: [] 与所选 functionIds', '入口からの経路と変更が 80 関数を超えます。関数を分けて追加してください', 'The entry paths and changes involve more than 80 functions. Add them in smaller batches'],
  ['比较画布最多支持 600 个显式选择的节点', '比較キャンバスに表示できる選択ノードは 600 個までです', 'A comparison canvas supports at most 600 selected nodes'],
  ['请给至少两个分组分别指定书签名和函数列表', '2 つ以上のグループに、ブックマーク名と関数一覧を指定してください', 'Give at least two groups, each with a bookmark name and functions'],
  ['分组书签名称重复：{a}', 'グループのブックマーク名が重複しています：{a}', 'Duplicate group bookmark name: {a}'],
  ['分组超过 80 个函数：{a}', 'グループの関数が 80 個を超えています：{a}', 'The group has more than 80 functions: {a}'],
  ['当前画布为空，添加变量时请同时指定至少一个相关函数', 'キャンバスは空です。変数と一緒に関連する関数を 1 つ以上指定してください', 'The canvas is empty. Add at least one related function together with the variables', 'offCanvas'],
  ['上游入口链超过 80 个函数，只加入了目标函数本体，没有加入上游', '上流の経路が 80 関数を超えたため、対象の関数だけを追加し、上流は追加していません', 'The upstream chain exceeds 80 functions, so only the target functions were added, without their callers'],
  // 移除与推断边
  ['当前处于比较视图（只读），退出比较后才能局部移除节点', '比較ビューは読み取り専用です。比較を終了してからノードを外してください', 'The comparison view is read-only. Leave it before removing nodes', 'comparison'],
  ['请提供要移除的 functions 或 excludePaths（例如 ["z144"]）', '外す対象を functions か excludePaths（例 ["z144"]）で指定してください', 'Pass functions or excludePaths to remove, for example ["z144"]'],
  ['当前画布为空，没有可移除的节点', 'キャンバスは空です。外せるノードはありません', 'The canvas is empty, so there is nothing to remove', 'offCanvas'],
  ['当前画布上没有匹配该条件的函数', 'キャンバスに条件に合う関数はありません', 'No function on the canvas matches'],
  ['比较模式不支持添加推断调用边', '比較中は推定した呼び出しを追加できません', 'Inferred calls cannot be added during a comparison', 'comparison'],
  ['edges 不能为空', 'edges を指定してください', 'edges must not be empty'],
  ['未解析到有效的调用边端点', '呼び出しの両端を特定できません。完全な「ファイル::関数名」を指定してください', 'Could not resolve the call endpoints. Pass full file::function ids'],
  // 布局
  ['比较模式不支持调整画布布局', '比較中はレイアウトを変更できません', 'The layout cannot be changed during a comparison', 'comparison'],
  ['当前画布为空，请先把函数加入画布', 'キャンバスは空です。先に関数を追加してください', 'The canvas is empty. Add functions first', 'offCanvas'],
  ['未知的画布布局操作', '不明なレイアウト操作です', 'Unknown layout action'],
  ['画布布局已变化，请重新查看当前布局', 'レイアウトが変わりました。action:"inspect" で確認し直してください', 'The layout changed. Check it again with action:"inspect"'],
  ['请提供画布节点的名称或 ID', 'キャンバス上のノード名か ID を指定してください', 'Pass the name or id of a canvas node'],
  ['画布节点「{a}」重名，请使用完整 ID：{b}', 'ノード「{a}」は同名があります。完全な ID を使ってください：{b}', 'Node "{a}" is ambiguous. Use a full id: {b}', 'ambiguous'],
  ['当前画布没有节点「{a}」，可用 action:"inspect" 查看现有节点', 'キャンバスにノード「{a}」はありません。action:"inspect" で確認してください', 'There is no node "{a}" on the canvas. List the nodes with action:"inspect"', 'offCanvas'],
  ['gap 必须为非负数', 'gap は 0 以上で指定してください', 'gap must not be negative'],
  ['moves 必须包含 1 至 200 项', 'moves は 1–200 件で指定してください', 'moves needs 1–200 entries'],
  ['移动坐标和偏移必须是有效数字', '座標と移動量は数値で指定してください', 'Coordinates and offsets must be numbers'],
  ['相对移动需要另一个参照节点和有效的 placement', '相対移動には別の基準ノードと有効な placement が必要です', 'A relative move needs another reference node and a valid placement'],
  ['请提供目标坐标、移动偏移或相对位置', '座標、移動量、または相対位置を指定してください', 'Pass target coordinates, offsets or a relative placement'],
  ['参照节点在该方向没有足够空间', '基準ノードのその方向に空きがありません', 'There is not enough space on that side of the reference node'],
  ['参照节点在该方向没有足够的无重叠空间', '基準ノードのその方向に重ならない空きがありません', 'There is not enough free space on that side of the reference node'],
  ['axis 必须为 x（同行）或 y（同列）', 'axis は x（横一列）か y（縦一列）です', 'axis must be x (one row) or y (one column)'],
  ['请选择 2 至 200 个要对齐的节点', '揃えるノードを 2–200 個指定してください', 'Choose 2–200 nodes to align'],
  ['请选择至少两个不同的画布节点', '異なるノードを 2 つ以上指定してください', 'Choose at least two different nodes'],
  ['请提供文件框或目录容器的 ID 或名称', 'ファイル枠かディレクトリ枠の ID または名前を指定してください', 'Pass the id or name of a file box or directory box'],
  ['容器「{a}」重名，请使用完整路径：{b}', '枠「{a}」は同名があります。完全なパスを使ってください：{b}', 'Box "{a}" is ambiguous. Use the full path: {b}', 'ambiguous'],
  ['当前画布没有文件框或目录容器「{a}」', 'キャンバスに枠「{a}」はありません', 'There is no file or directory box "{a}" on the canvas', 'offCanvas'],
  ['move_group 需要提供 group 或 moves', 'move_group には group か moves が必要です', 'move_group needs group or moves'],
  ['相对移动容器需要另一个参照容器和有效的 placement', '枠の相対移動には別の基準枠と有効な placement が必要です', 'Moving a box relatively needs another reference box and a valid placement'],
  ['至少需要 2 个文件框或目录容器才能对齐', '揃えるには枠が 2 つ以上必要です', 'At least two boxes are needed to align'],
  ['调整后文件框或目录容器会重叠，请改用其他位置', 'その位置では枠が重なります。別の位置を指定してください', 'Boxes would overlap there. Choose another position'],
  // 构建配置与会话
  ['summarize_cproject 需要提供 file（如 ".cproject" 或 "CPU0/.cproject"）', 'summarize_cproject には file（例 "CPU0/.cproject"）が必要です', 'summarize_cproject needs file, for example "CPU0/.cproject"'],
  ['未找到构建文件：{a}', 'ビルドファイルが見つかりません：{a}。action:"scan" で一覧を確認してください', 'Build file not found: {a}. List them with action:"scan"', 'notFound'],
  ['工程内未找到或无权访问构建文件：{a}', 'ビルドファイルが見つからないか、アクセスできません：{a}', 'The build file was not found or is not accessible: {a}', 'notFound'],
  ['该文件可能存有密码或密钥，不提供给模型：{a}', 'パスワードや鍵を含む可能性があるため、モデルには渡しません：{a}', 'This file may hold passwords or keys and is not passed to the model: {a}'],
  ['工程已切换，请刷新对话列表', 'プロジェクトが切り替わりました。チャット一覧を更新してください', 'The project was switched. Refresh the chat list'],
  ['本轮 AI 请求已存在', 'このターンは既に処理中です', 'This turn is already running'],
  ['用户已取消', 'キャンセルしました', 'Cancelled'],
  ['已取消', 'キャンセルしました', 'Cancelled'],
];
const columns = { ja: 1, en: 2 };
const patterns = rows.map(row => {
  const names = [];
  const source = row[0].split(/(\{\w+\})/).map(part => {
    if (!/^\{\w+\}$/.test(part)) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    names.push(part.slice(1, -1));
    return '([\\s\\S]*?)';
  }).join('');
  return { regex: new RegExp('^' + source + '$'), names, row };
});

export const TOOL_ERROR_TEMPLATES = rows.map(([zh]) => zh);

export function localizeToolError(message, language) {
  const column = columns[language];
  if (!column || typeof message !== 'string' || !/[\u4e00-\u9fff]/.test(message)) return message;
  for (const { regex, names, row } of patterns) {
    const match = regex.exec(message);
    if (match) return row[column].replace(/\{(\w+)\}/g, (_, name) => match[names.indexOf(name) + 1]);
  }
  return message;
}

/** 报错原因：ambiguous、notFound、offCanvas、comparison；表中没有标明的返回空。 */
export function toolErrorCode(message) {
  return patterns.find(({ regex }) => regex.test(String(message ?? '')))?.row[3] || '';
}
