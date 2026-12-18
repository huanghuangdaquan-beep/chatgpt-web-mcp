export const SELECTORS = {
  composer: [
    "#prompt-textarea",
    "[data-testid='prompt-textarea']",
    "textarea[placeholder*='Message']",
    "textarea[placeholder*='发送消息']",
    "[contenteditable='true'][data-virtualkeyboard='true']",
    "main [contenteditable='true']",
  ],
  sendButton: [
    "button[data-testid='send-button']",
    "button[aria-label='Send prompt']",
    "button[aria-label='发送提示']",
    "button[aria-label='Send message']",
    "button[aria-label='发送消息']",
    "button[aria-label='Send']",
    "button[aria-label='发送']",
  ],
  stopButton: [
    "button[data-testid='stop-button']",
    "button[aria-label='Stop answering']",
    "button[aria-label='Stop generating']",
    "button[aria-label='Stop streaming']",
    "button[aria-label='Stop response']",
    "button[aria-label='停止生成']",
    "button[aria-label='停止回答']",
    "button[aria-label='停止响应']",
    "button[aria-label='Stop']",
    "button[aria-label='停止']",
  ],
  assistantMessages: [
    "[data-message-author-role='assistant']",
    // 2026 layout: the assistant answer body carries this markdown style
    // marker and contains only the answer text (role headings are siblings).
    "[data-markdown-text-style='assistant-message']",
    // New ChatGPT layouts render a section wrapper around the role node.
    // Select the wrapper only when the role node is absent, otherwise one
    // message would be counted twice.  Thinking/reasoning wrappers are not
    // assistant answers; including them makes a completed answer look like
    // an active generation forever when the shimmer node is left in the DOM.
    "article[data-turn='assistant']:not(:has([data-message-author-role='assistant']))",
    "section[data-turn='assistant']:not(:has([data-message-author-role='assistant']))",
  ],
  userMessages: [
    "[data-message-author-role='user']",
    "[data-user-message-bubble='true']",
    "article[data-turn='user']:not(:has([data-message-author-role='user']))",
    "section[data-turn='user']:not(:has([data-message-author-role='user']))",
  ],
  // Markers that mean "a response is still being produced" inside the last
  // assistant node (legacy) or on the conversation container (2026 layout
  // keeps the active turn marker on the turn wrapper, not the answer body).
  streamingMarkers: [
    "[data-is-streaming='true']",
    ".result-streaming",
    "[class*='loading-shimmer']",
    "[data-testid*='thinking']",
  ],
  activeTurnMarkers: [
    "[data-talvt-turn-state='in_progress']",
    "[data-talvt-turn-state='streaming']",
  ],
  fileInput: [
    "input[type='file']",
  ],
  attachmentButton: [
    "button[data-testid='composer-plus-btn']",
    "button[aria-label*='Attach']",
    "button[aria-label*='Upload']",
    "button[aria-label*='添加']",
    "button[aria-label*='上传']",
  ],
  webSearchHints: [
    "[data-inline-selection-pill][data-id='search']",
    "[data-system-hint-type='search']",
    // 2026 layout: an enabled Web search capability renders as a removable
    // chip in the composer footer (sibling of the contenteditable).
    "button[aria-label='移除 网页搜索']",
    "button[aria-label*='移除 网页搜索']",
    "button[aria-label='Remove web search']",
    "button[aria-label*='Remove web search']",
    "[data-composer-leading-controls] button[aria-label*='网页搜索']",
  ],
  uploadMenuItems: [
    "[role='menuitem']:has-text('Add photos & files')",
    "[role='menuitem']:has-text('Upload from computer')",
    "[role='menuitem']:has-text('添加照片和文件')",
    "[role='menuitem']:has-text('上传文件')",
    "button:has-text('Add photos & files')",
    "button:has-text('添加照片和文件')",
  ],
  unarchiveButtons: [
    "button[data-testid='unarchive-button']",
    "button[aria-label='Unarchive']",
    "button[aria-label='取消归档']",
    "button:has-text('Unarchive')",
    "button:has-text('取消归档')",
  ],
  modelButtons: [
    "button[data-testid='model-switcher-dropdown-button']",
    "button[aria-label*='Model selector']",
    "button[aria-label*='模型选择']",
  ],
  modeButtons: [
    "button[role='radio'][aria-checked]",
    "[role='radiogroup'] button[role='radio']",
  ],
  // Merged model picker (ChatGPT 2026 layout):
  //   simple view   = [data-model-picker-view="simple"]   header + power slider
  //   advanced view = [data-model-picker-view="advanced"] radio list of models
  modernPickerRoots: [
    "[data-radix-popper-content-wrapper]:visible [data-model-picker-view]",
    "[data-model-picker-view]:visible",
  ],
  modernPickerToggles: [
    "[data-model-picker-view-toggle='true']",
    "[role='menuitem'][aria-label='选择模型']",
    "[role='menuitem'][aria-label='Select model']",
  ],
  advancedLabels: [
    "高级",
    "Advanced",
  ],
  modelRowLabels: [
    "模型",
    "Model",
  ],
  thinkingRowLabels: [
    "思考强度",
    "Thinking intensity",
    "Thinking effort",
    "Reasoning effort",
  ],
  thinkingSliders: [
    "[role='slider']",
    "input[type='range']",
  ],
  answerTierSliders: [
    "[role='slider'][aria-valuetext*='能力']",
    "[role='slider'][aria-label*='能力']",
    "[role='slider'][aria-valuetext*='capability' i]",
    "[role='slider'][aria-label*='capability' i]",
    "[role='slider']",
    "input[type='range']",
  ],
  temporaryChatButtons: [
    "button[data-testid='temporary-chat-button']",
    "button[aria-label*='Temporary chat']",
    "button[aria-label*='临时对话']",
    "button[aria-label*='临时聊天']",
    "button:has-text('Temporary')",
    "button:has-text('临时对话')",
    "button:has-text('临时聊天')",
  ],
  newChatLinks: [
    "a[data-testid='create-new-chat-button']",
    "a[aria-label='New chat']",
    "a[aria-label='新建聊天']",
    // 2026 layout: the sidebar "新聊天" entry is a plain <button>.
    "button[aria-label='新聊天']",
    "button[aria-label='New chat']",
    "button:has-text('新聊天')",
    "button:has-text('New chat')",
    "a[href='/']",
  ],
  historyLinks: [
    "nav a[href^='/c/']",
    "aside a[href^='/c/']",
    "a[data-testid^='history-item-'][href^='/c/']",
    "a[href^='/c/']",
  ],
  historySearchButtons: [
    "button[data-testid='search-button']",
    "button[aria-label='Search chats']",
    "button[aria-label='搜索聊天']",
    "button[aria-label='Search']",
    "button[aria-label='搜索']",
    "button:has-text('Search chats')",
    "button:has-text('搜索聊天')",
    "button:has-text('Search')",
    "button:has-text('搜索')",
  ],
  historySearchInputs: [
    "input[placeholder*='Search chats']",
    "input[placeholder*='搜索聊天']",
    "[role='dialog'] input",
    "[role='dialog'] [contenteditable='true']",
  ],
};

export const TEXT = {
  login: ["Log in", "Sign up", "登录", "注册"],
  temporary: ["Temporary", "Temporary Chat", "临时", "临时对话"],
  newChat: ["New chat", "新聊天", "新建聊天", "开始新对话"],
  uploadFinished: ["Upload complete", "已上传", "上传完成"],
};
