// 提取规则常量、正则与默认配置（前后端共用，纯 ESM）

export const ACTION_WORDS = [
  '提交', '别忘了', '别忘', '报名', '完成', '通知', '安排', '参加', '回复',
  '填写', '上传', '打印', '准备', '开会', '考试', '截止', '提醒', '缴费',
  '领取', '收集', '签到', '必须', '须', '确认', '核对', '签字', '补选',
  '打卡', '报到', '汇总', '审核', '筹备会', '发我', '发一下', '交', '做', '写', '带', '填', '传'
];

// 群里约的活动也是"要做的事"，只收多字活动名，避免「打」在「打折/打算/打车」里误命中。
export const ACTIVITY_WORDS = [
  '打球', '打篮球', '打羽毛球', '打乒乓球', '打网球', '打排球', '踢球', '踢足球',
  '跑步', '游泳', '健身', '爬山', '骑行', '徒步', '露营', '钓鱼', '滑雪', '滑冰',
  '逛街', '看电影', '看球', '排练', '训练', '聚餐'
];

export const SINGLE_ACTION_SKIP_NEXT = {
  '交': '流往换集融锋汇际谈友易通涉代',
  '带': '来动头领',
  '须': '知',
  '填': '充埋海',
  '传': '统说奇播染真闻闻递'
};

export const SINGLE_ACTION_SKIP_PREV = {
  '交': '外社性',
  '带': '腰皮磁地纽',
  '须': '胡触',
  '填': '补',
  '传': '宣遗传口'
};

export const WEAK_WORDS = [
  '到时候', '要不要', '再说', '可能', '有空', '考虑', '要不', '也许', '大概', '想', '看看', '如果', '以后'
];

export const WEAK_SKIP_NEXT = { '想': '出到法象必方' };
export const WEAK_SKIP_PREV = { '想': '思梦理感' };

export const IMPERATIVE_RE = /(?:请(?!问)|麻烦|务必|一定要|记得|别忘了|别忘|尽快|抓紧|须在|须于|需在|需于)/;
export const NEG_PREFIX_RE = /(?:已经|已|不用|无需|不必|不需要|无须|没有|没|重复)(?:再)?/;
export const CANCEL_NOTICE_RE = new RegExp(
  '(?:课|例会|会议|活动|考试|体测|测试|体检|讲座|比赛|班车|安排|聚会|见面会|球局|纸质版|作业|排练|值班|答辩|' +
  ACTIVITY_WORDS.join('|') +
  ')[^，。！？；]{0,12}(?:取消|作废|暂停|不用交|不必交|免交|无需再交)'
);
export const PAST_COMPLETED_RE = /(?:已经|已)[^，。！？；]{0,14}(?:完了|好了|交了|提交了|报销了|处理好了|办好了|搞定了)/;

export const QUESTION_END_RE = /(?:吗|呢|嘛)[。.!！?？\s]*$/;
export const QUESTION_WORD_RE = /(?:怎么|怎样|为什么|为啥|什么|啥|哪个|哪天|哪次|哪里|多少|几点|多少钱|谁有)/;

export const TIME_RE = /(\d{4}\s*[年./-]\s*(?:1[0-2]|0?[1-9])\s*[月./-]\s*(?:3[01]|[12]\d|0?[1-9])\s*[日号]?|[一二三四五六七八九十两\d]{1,3}\s*个?(?:小时|分钟|天|日|周|星期|个月|月|年|工作日)\s*(?:之后|以后|后|以内|之内|内)|(?:明年|后年)?(?:1[0-2]|0?[1-9])\s*月\s*(?:3[01]|[12]\d|0?[1-9])\s*[日号]?(?:[（(]周[一二三四五六日天][）)])?(?:上午|下午|晚上|中午|早|晚|凌晨|傍晚)?(?:\d{1,2}[:：]\d{2}(?:[-~至]\d{1,2}[:：]\d{2})?|(?:\d{1,2}|[一二三四五六七八九十两]{1,3})点(?:半|\d{1,2}分|[一二三四五六七八九十]{1,3}分)?)?|(?:这|本|下|上)个?月\s*(?:3[01]|[12]\d|0?[1-9])\s*[日号]|(?:这个?|本|下个?|上个?)?月(?:底|末|初)|(?:这|本|下|上)周(?:内|以内|之内)|(?:大后天|今天|明天|后天|今晚|明早|明晚|(?:下下|这|本|下|上)?周末|(?:下下|这|本|下|上)周[一二三四五六日天]?|星期[一二三四五六日天]|礼拜[一二三四五六日天]|周[一二三四五六日天])(?:[、和到至~-]?周[一二三四五六日天])?(?:上午|下午|晚上|中午|早|晚|凌晨|傍晚)?(?:\d{1,2}[:：]\d{2}|(?:\d{1,2}|[一二三四五六七八九十两]{1,3})点(?:半|\d{1,2}分|[一二三四五六七八九十]{1,3}分)?|\d{1,2}[日号])?|(?:上午|下午|晚上|中午|凌晨|傍晚|早上|夜里)(?:\d{1,2}[:：]\d{2}|(?:\d{1,2}|[一二三四五六七八九十两]{1,3})点(?:半|\d{1,2}分|[一二三四五六七八九十]{1,3}分)?)|(?:放学|下课|上课|上班|下班|午休|睡觉|睡前|午饭|晚饭)(?:之前|之后|以前|以后|前|后)|(?<!\d)(?:1[0-2]|0?[1-9])[./-](?:3[01]|[12]\d|0?[1-9])(?!\d)[日号]?|(?:3[01]|[12]\d|0?[1-9])[日号](?:上午|下午|晚上|中午|凌晨|傍晚|早上|夜里)?(?:\d{1,2}[:：]\d{2}|(?:\d{1,2}|[一二三四五六七八九十两]{1,3})点(?:半|\d{1,2}分|[一二三四五六七八九十]{1,3}分)?)?)(?:之前|前|截止)?/;

export const MENTION_RE = /@我/i;
export const AT_ALL_RE = /@(?:全体成员|全体|所有人|大家|all)/i;

export const COLLECTIVE_WORDS = [
  '我班', '我们班', '全班', '本班', '各位同学', '同学们', '全体同学', '全体成员', '请大家', '所有人', '各位'
];

export const REQUEST_WORDS = [
  '帮忙', '帮我', '帮一下', '借我', '借一下', '发我', '发一下', '麻烦', '谁能', '有没有人'
];

export const CHOICE_RE = /[一二三四五六七八九十两\d]+选[一二三四五六七八九十两\d]+/g;

export const LABEL_RE = /^(?:注|注意|说明|备注|附注|提示|温馨提示|补充|规则|格式|条件|方式|要求|截止时间|时间|活动时间|报名时间|地点|活动地点|对象|参与对象|面向|主题|活动|内容|活动内容|报名方式|主办|承办|礼品|福利|提醒|PS|ps)$/;
export const LABEL_PREFIX_RE = /^(?:注|注意|说明|备注|附注|提示|温馨提示|补充|规则|格式|条件|方式|要求|截止时间|时间|地点|对象|提醒|PS)\s*[:：]\s*/;
export const NOTE_LABELS = ['注', '说明', '备注', '附注', '补充', '规则', '格式', '条件', '方式', '温馨提示'];

export const NAME_RE = /^[^，。！？；、,;!?]{1,18}$/;
export const PAREN_RE = /[（(][^）)]*[）)]/g;

export const SPLIT_HARD_RE = /[。；！？!?;]/;
export const SPLIT_SOFT_RE = /，(?=(?:并且|然后|还要|而且|另外|同时|以及|再(?!说)|并))/;
export const LEAD_CONJ_RE = /^(?:并且|然后|还要|而且|另外|同时|以及|并|再)[，,]?/;
export const CONDITION_HEAD_RE = /^(?:如果|若是|要是|万一|若|凡)/;

export const STORAGE_KEY = 'group-chat-todo:v1';
export const AI_CFG_KEY = 'group-chat-todo:ai';
export const AI_CACHE_KEY = 'group-chat-todo:ai-cache';
export const AI_PROMPT_VERSION = '4';
export const AI_MAX_CHAT = 12000;

export const AI_PRESETS = {
  deepseek: {
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-flash',
    hint: 'DeepSeek 官方接口；默认 deepseek-flash，也可改为 deepseek-chat / deepseek-reasoner。'
  },
  qwen: {
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    hint: '阿里云百炼 OpenAI 兼容接口；常用模型 qwen-plus、qwen-turbo、qwen-max。'
  },
  zhipu: {
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
    hint: '智谱 BigModel 开放平台；glm-4-flash 免费可用，识图可填 glm-4v-flash。'
  },
  kimi: {
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-8k',
    hint: '月之暗面 Kimi 开放平台；常用模型 moonshot-v1-8k、kimi-k2-0905-preview。'
  },
  doubao: {
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    model: 'doubao-1-5-pro-32k-250115',
    hint: '字节火山方舟接口；模型栏填官方 Model ID 或你的推理接入点 ID（ep-…）。'
  },
  siliconflow: {
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    hint: '硅基流动聚合平台；支持免费 Qwen/GLM 及 DeepSeek-V3 等模型，直接填模型全名。'
  },
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    hint: 'OpenAI 官方接口；需公网可访问或填写兼容中转地址。'
  },
  ollama: {
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b',
    hint: '本机 Ollama 服务，API Key 可留空（仅本机 npm start 访问时可用）。'
  },
  custom: {
    baseUrl: '',
    model: '',
    hint: '填写任意 OpenAI 兼容协议的 /v1 地址与模型名。'
  }
};

export const SAMPLE_CHAT = [
  '班长 09:12 大家早上好，降温注意保暖',
  '同学甲 09:13 收到',
  '班长 09:15 明天下午5点前交高数作业，别忘',
  '同学乙 09:16 好的',
  '文体委员 09:20 周五之前报名运动会，@全体成员',
  '同学丙 09:21 我要报名100米',
  '学习委员 09:30 记得把实验报告提交到系统',
  '小明 09:33 中午一起吃饭吗',
  '班长 09:40 明天下午5点前交高数作业，别忘',
  '同学丁 09:41 周末可能要去实验室，到时候再说',
  '老师 09:50 @我 下课后交一下作业本',
  '辅导员 09:55 我班学生须在10.21心理普查，请大家按照通知要求完成，谢谢',
  '同学甲 10:00 今晚的选修课取消了',
  '小红 10:05 谁有上学期的高数笔记'
].join('\n');
