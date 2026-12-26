# قرارداد RPC امن بین Control Plane و Capacity Provider در VIRAN

**وضعیت:** طراحی معماری نسخه ۱؛ Draft برای بازبینی.  
**مبنای تصمیم:** PR109 و تصمیم‌های مصوب D1 تا D10، به‌علاوه Admission Gate G1 تا G7.  
**دامنه:** قرارداد پیام، احراز هویت سرویس، مجوز عملیات، idempotency، replay protection، fencing، گزارش‌دهی و reconciliation.  
**محدودیت اجرا:** این سند هیچ Runtime، API route، DDL، Migration، Binding، Secret، Scheduler، Queue، Cloudflare Account/Resource یا Deployment ایجاد یا تغییر نمی‌دهد.

## ۱. اهداف و اصول غیرقابل‌نقض

1. Control Plane مرجع تصمیم‌گیری تجاری، Subscription، تخصیص، Gate، Coordinator و Quota Ledger باقی می‌ماند.
2. Provider فقط عملیات منابع متعلق به خودش را انجام می‌دهد و حق تغییر Wallet، سفارش، Subscription، Grant، رزرو Quota یا ظرفیت Provider دیگر را ندارد.
3. هر Provider هویت سرویس، کلیدها، فضای فرمان، allowlist هدف‌ها و Audit مستقل دارد.
4. تمام فرمان‌های تغییردهنده باید احراز هویت، مجوزدهی، اعتبارسنجی، deduplicate و fencing شوند.
5. پاسخ timeout، قطع شبکه یا خطای مبهم هرگز به موفقیت یا شکست قطعی تعبیر نمی‌شود؛ وضعیت به `uncertain` می‌رود تا readback/reconciliation معتبر آن را روشن کند.
6. هیچ فرمان یا گزارش Provider به‌تنهایی مجوز تخصیص مشتری یا آزادسازی منابع مرکزی نیست.
7. داده‌های Provider حداقلی و مستعارند؛ اطلاعات هویتی و مالی مشتری از مرز Provider عبور نمی‌کند.
8. خطای یک Provider نباید دسترسی یا ظرفیت Providerهای دیگر را تغییر دهد.

## ۲. طرفین و جهت ارتباط

### ۲.۱ Control Plane
- تنها صادرکننده فرمان عملیاتی مجاز به Provider است.
- برای هر Provider یک هویت سرویس و مجوزهای مستقل نگه می‌دارد.
- نتیجه فرمان را با command ID پایدار و readback بررسی می‌کند.
- سیاست تجاری، انتخاب Worker، Subscription و چرخه Grant را خودش کنترل می‌کند.

### ۲.۲ Provider Worker
- فقط فرمان‌های امضاشده از Control Plane مجاز را می‌پذیرد.
- target را با Provider ID و Worker ID ثبت‌شده در allowlist تطبیق می‌دهد.
- فقط منابعی را تغییر می‌دهد که مالکیت و scope آن‌ها برای همان Provider تأیید شده است.
- گزارش Health، Capability، Capacity و Usage را با هویت و sequence مستقل ارائه می‌کند.
- به D1 تجاری، Wallet، فهرست مشتریان، کلید Providerهای دیگر یا اختیار تجاری دسترسی ندارد.

### ۲.۳ جهت ارتباط
- فرمان‌های عملیاتی: Control Plane → Provider.
- گزارش‌های رویدادی: Provider → Control Plane، با همان الزامات هویت، امضا، replay protection و idempotency.
- هیچ ارتباط مستقیم Provider → Quota Ledger، Admission Gate یا Worker Coordinator مجاز نیست.
- هیچ endpoint عمومی، مشتری یا Telegram Bot اجازه فراخوانی فرمان‌های داخلی Provider RPC را ندارد.

## ۳. قرارداد نسخه‌دار و سازگاری

- شناسه قرارداد در هر پیام الزامی است: `contract = "viran.provider-rpc"`.
- نسخه اولیه پیشنهادی: `contractVersion = "1.0"`.
- نسخه اصلی ناسازگار باید با نسخه Major جدید منتشر شود؛ تغییرات سازگار در همان Major با Minor افزایش‌یافته ثبت شوند.
- گیرنده باید نسخه و operation را پیش از هر اثر جانبی اعتبارسنجی کند.
- نسخه ناشناخته، downgrade ناخواسته یا حذف فیلد امنیتی الزامی باید رد شود.
- مذاکره نسخه فقط در پاسخ به درخواست احراز هویت‌شده انجام می‌شود؛ پیام unsigned یا fallback به نسخه ضعیف‌تر ممنوع است.
- Provider تا وقتی نسخه موردنیاز Control Plane و capabilityهای لازم را اثبات نکرده، واجد تخصیص واقعی نیست.

## ۴. پوش پیام و امضای رمزنگاری

### ۴.۱ فیلدهای منطقی پیام

هر درخواست و پاسخ باید حداقل این فیلدهای معنایی را داشته باشد:

| فیلد | الزام | توضیح |
|---|---|---|
| contract | اجباری | شناسه قرارداد |
| contractVersion | اجباری | نسخه دقیق قرارداد |
| messageType | اجباری | command، response یا event |
| operation | اجباری | نام عملیات allowlistشده |
| providerId | اجباری | شناسه داخلی Provider در VIRAN |
| workerId | مشروط | شناسه Worker هدف؛ برای عملیات سطح Provider می‌تواند خالی باشد |
| commandId | اجباری | شناسه یکتای پایدار فرمان |
| correlationId | اجباری | پیوند درخواست، پاسخ و reconciliation |
| issuedAt | اجباری | زمان صدور UTC |
| expiresAt | اجباری برای command | پایان اعتبار پذیرش فرمان؛ سیاست عددی هنوز تعیین نشده |
| nonce | اجباری | مقدار یکتا برای جلوگیری از replay |
| keyId | اجباری | شناسه کلید امضاکننده |
| fencingGeneration | مشروط و برای mutation اجباری | نسل یکنواخت و افزایشی برای جلوگیری از اثر فرمان قدیمی |
| payload | اجباری | داده مختص operation |
| payloadHash | اجباری | hash بدنه canonical |
| signature | اجباری | امضای دیجیتال روی پیام canonical |

این جدول قرارداد معنایی است؛ هنوز JSON Schema نهایی یا کد serializer تصویب نشده است.

### ۴.۲ امضا و canonicalization

- D4 استفاده از هویت‌های نامتقارن مستقل برای Control Plane و هر Provider را تصویب کرده است.
- Ed25519 گزینه پیش‌فرض طراحی است، اما فقط پس از اثبات پشتیبانی امن در Runtime واقعی Cloudflare Worker و آزمون fixture مستقل قابل انتخاب نهایی است.
- پیش از پیاده‌سازی باید canonicalization دقیق، encoding، ترتیب فیلدها، قواعد Unicode، نمایش عددها، حذف/تمایز null و absent، و محاسبه body hash به‌صورت test vector مستقل تثبیت شود.
- امضا باید تمام عناصر امنیتی را پوشش دهد: نسخه قرارداد، نوع پیام، operation، هویت مبدأ و مقصد، command ID، timestamp، nonce، content type، target، fencing generation و hash بدنه.
- پاسخ نیز باید توسط کلید مستقل طرف پاسخ‌دهنده امضا شود و به commandId و correlationId درخواست اصلی متصل باشد.
- کلید خصوصی فقط در Secret محیط همان سرویس باقی می‌ماند؛ کلید خصوصی هرگز در Registry، D1، log یا پیام قرار نمی‌گیرد.
- کلید عمومی و وضعیت اعتبار آن در Registry مجاز ثبت می‌شود.
- الگوریتم، encoding یا نسخه ضعیف‌تر نباید در زمان خطا به‌صورت silent fallback انتخاب شود.

### ۴.۳ جداسازی هویت‌ها

- Control Plane یک service identity دارد.
- هر Provider یک service identity مستقل دارد.
- هر کلید دارای keyId، مالک، نقش، زمان اعتبار، وضعیت و نسخه است.
- کلید Provider A برای Provider B معتبر نیست؛ حتی اگر هر دو تحت مالکیت یک شخص باشند.
- هویت Cloudflare Account Management API Token با RPC identity یکی نیست و در MVP برای اجرای RPC لازم نیست.

## ۵. احراز هویت، مجوزدهی و اعتبار پیام

گیرنده باید به همین ترتیب و پیش از هر اثر جانبی بررسی کند:

1. اندازه و ساختار پیام در حد امن و قابل‌قبول است.
2. contract و contractVersion پشتیبانی می‌شود.
3. keyId شناخته‌شده، فعال و متعلق به هویت ادعاشده است.
4. امضا و payloadHash دقیقاً معتبرند.
5. issuedAt و expiresAt در محدوده سیاست زمانی نسخه‌دارند؛ سیاست clock skew باید قبل از پیاده‌سازی عددگذاری و آزموده شود.
6. nonce قبلاً برای همان هویت/دامنه مصرف نشده است؛ ثبت nonce باید در برابر رقابت و restart مقاوم باشد.
7. commandId با payloadHash ثبت‌شده سازگار است.
8. هویت caller مجاز به operation مشخص است.
9. providerId و workerId با target واقعی و allowlist هم‌خوانی دارند.
10. fencingGeneration قدیمی‌تر از آخرین نسل پذیرفته‌شده نیست.
11. وضعیت lifecycle Provider/Worker اجازه همان operation را می‌دهد.
12. فقط پس از عبور تمام بررسی‌ها، transition مجاز آغاز می‌شود.

هر خطای احراز هویت، مجوز، schema، target، replay یا fencing باید fail closed کند. پیام ردشده نباید هیچ mutation جز ثبت Audit امنیتی حداقلی ایجاد کند.

## ۶. مدل command و idempotency

### ۶.۱ شناسه و اثر فرمان

- Control Plane پیش از ارسال، commandId و payloadHash را پایدار ثبت می‌کند.
- retry همان عملیات باید همان commandId، payloadHash، target، fencingGeneration و معنای payload را استفاده کند.
- همان commandId با همان hash باید نتیجه/وضعیت قبلی را به‌شکل idempotent برگرداند.
- همان commandId با hash متفاوت باید رد و به‌عنوان تعارض امنیتی/یکپارچگی Audit شود.
- برای یک intent جدید، commandId جدید صادر می‌شود؛ تغییر payload در retry مجاز نیست.
- تولید commandId جدید برای دور زدن وضعیت uncertain ممنوع است.

### ۶.۲ وضعیت‌های فرمان

| وضعیت | معنا |
|---|---|
| created | در Control Plane ثبت شده، هنوز ارسال نشده |
| dispatched | ارسال آغاز شده، پاسخ نهایی دریافت نشده |
| accepted | Provider اعتبار پیام و مجوز را تأیید کرده؛ اثر نهایی هنوز اثبات نشده |
| running | عملیات در حال اجراست |
| succeeded | نتیجه نهایی با شواهد و readback معتبر اثبات شده |
| rejected | پیش از اثر جانبی یا طبق قرارداد، با دلیل قطعی رد شده |
| failed_terminal | شکست قطعی عملیات با وضعیت نهایی قابل‌اثبات |
| uncertain | نتیجه به‌علت timeout، قطع ارتباط یا تناقض شواهد نامعلوم است |
| reconciling | readback/recovery در حال انجام است |

- `accepted` معادل `succeeded` نیست.
- timeout از `dispatched`، `accepted` یا `running` به `uncertain` می‌رود، نه `failed_terminal`.
- `uncertain` فقط با شواهد معتبر و transition ثبت‌شده حل می‌شود.
- وضعیت terminal نباید با پاسخ دیررس قدیمی به وضعیت قبلی بازگردد.

### ۶.۳ نگهداری deduplication

- رکورد commandId، hash، caller، target، keyId، fencing generation، نتیجه و وضعیت reconciliation باید به‌اندازه‌ای نگهداری شود که replay و retry معتبر قابل تشخیص باشد.
- مدت retention عددی هنوز تعیین نشده و باید با بیشینه عمر فرمان، پنجره replay، بازیابی و الزامات ممیزی سازگار شود.
- حذف رکورد dedupe نباید امکان اجرای دوباره فرمان قدیمی را ایجاد کند؛ پس از retention نیز expiry/fencing باید مانع پذیرش آن شود.

## ۷. Fencing و ترتیب فرمان‌ها

- هر جریان mutation برای target مشخص، fencingGeneration یکنواخت و افزایشی دارد.
- Provider آخرین generation پذیرفته‌شده را به‌صورت durable نگه می‌دارد.
- فرمان با generation کوچک‌تر رد می‌شود.
- generation برابر فقط برای همان commandId و payloadHash تکراری مجاز است؛ فرمان مستقل با generation برابر باید رد شود.
- generation بزرگ‌تر فقط پس از احراز هویت، مجوز و اعتبارسنجی کامل ثبت می‌شود.
- فرمان قدیمی حتی با امضای صحیح، اگر fencing آن منقضی شده باشد، نباید اثر جانبی داشته باشد.
- ترتیب بین دو target مستقل، بدون نیاز معماری، global فرض نمی‌شود.
- در عملیات چند Worker یا چند Provider، هر target باید fencing scope مستقل داشته باشد؛ عملیات گروهی به موفقیت یا rollback فرضی کل گروه تبدیل نمی‌شود.

## ۸. عملیات نسخه ۱

نام‌های زیر نام منطقی operation هستند؛ route، HTTP method و schema اجرایی هنوز تعیین نشده‌اند.

### ۸.۱ خواندن و معرفی قابلیت‌ها

| Operation | جهت | اثر مجاز |
|---|---|---|
| provider.describe | Control → Provider | اعلام هویت Provider، نسخه قرارداد و وضعیت قابلیت‌های پشتیبانی‌شده |
| worker.capabilities.get | Control → Provider | خواندن قابلیت‌های یک Worker مجاز |
| worker.health.challenge | Control → Provider | اجرای probe غیرمخرب و پاسخ با timestamp/sequence |
| worker.capacity.snapshot.get | Control → Provider | خواندن snapshot ظرفیت با منبع و زمان اندازه‌گیری |
| assignment.read | Control → Provider | readback وضعیت یک assignment مستعار متعلق به همان Provider |

پاسخ‌های خواندنی نیز باید امضا، freshness و target validation داشته باشند. گزارش Health یا Capacity قدیمی، نامعتبر یا ناقص به وضعیت healthy/free تبدیل نمی‌شود.

### ۸.۲ تغییر وضعیت تخصیص

| Operation | جهت | اثر مجاز |
|---|---|---|
| assignment.provision | Control → Provider | ایجاد/آماده‌سازی منابع لازم برای assignment مستعار و مجاز |
| assignment.revoke | Control → Provider | لغو credential یا دسترسی همان assignment طبق scope دقیق |
| assignment.drain | Control → Provider | توقف پذیرش تخصیص جدید برای target مشخص؛ بدون ادعای قطع اتصال‌های موجود |
| assignment.read | Control → Provider | readback وضعیت واقعی برای reconciliation |

- Provision باید به یک assignment مستعار، Worker مشخص، policy/config version و fencing generation متصل باشد.
- Provision نباید Subscription، Wallet، Grant یا رزرو Quota ایجاد کند.
- Revoke یا Drain به‌تنهایی اثبات نمی‌کند اتصال جاری خاتمه یافته یا منابع Coordinator آزاد شده‌اند.
- رفتار اتصال‌های موجود تابع G6 و D7 است؛ شواهد terminal باید جداگانه تولید و توسط Control Plane ارزیابی شود.
- درخواست revoke تکراری با همان commandId باید idempotent باشد.
- Provision یا Revoke با نتیجه نامعلوم باید readback شود؛ ارسال commandId جدید برای تکرار همان intent ممنوع است.

### ۸.۳ گزارش رویداد از Provider

| Event | جهت | اثر در Control Plane |
|---|---|---|
| worker.health.report | Provider → Control | ورودی شواهد سلامت؛ تصمیم eligibility با Control Plane |
| worker.capacity.report | Provider → Control | ورودی snapshot ظرفیت؛ اعتبارسنجی و محاسبه ظرفیت در Control Plane |
| assignment.usage.report | Provider → Control | گزارش usage با sequence و assignment مستعار؛ نه settlement خودکار Grant |
| assignment.lifecycle.report | Provider → Control | گزارش وضعیت provisioning/revoke/drain؛ نیازمند readback و reconciliation |

هر event باید eventId یکتا، providerId، workerId در صورت نیاز، sequence افزایشی در scope مشخص، observedAt، payloadHash و امضای معتبر داشته باشد.

## ۹. گزارش Usage و محدودیت ادعای تحویل

- Provider فقط usage مربوط به assignment مستعار و مجاز را گزارش می‌کند.
- گزارش شامل sequence، بازه اندازه‌گیری، جهت‌های ورودی/خروجی و منبع شمارنده است.
- گزارش تکراری deduplicate می‌شود؛ گزارش خارج از ترتیب یا دارای sequence gap وارد وضعیت reconciliation می‌شود.
- شمارنده محلی، bytes پذیرفته‌شده توسط socket، موفقیت send یا بسته‌شدن WebSocket به‌تنهایی اثبات تحویل end-to-end نیست.
- گزارش Provider به‌تنهایی Grant را settle نمی‌کند و quota reservation یا Coordinator slot را آزاد نمی‌کند.
- تا زمانی که منبع authoritative و terminal evidence برای تحویل مبهم Relay تعریف و آزموده نشده، مانده نامعلوم باید unresolved باقی بماند؛ write-off یا صفر فرض‌کردن مجاز نیست.

## ۱۰. پاسخ خطا و طبقه‌بندی نتیجه

پاسخ باید دارای code پایدار، retryability، وضعیت command و correlationId باشد؛ متن خطا برای نمایش انسانی است و مبنای منطق برنامه نیست.

| کلاس خطا | نمونه | رفتار |
|---|---|---|
| authentication | امضای نامعتبر، کلید لغوشده | رد؛ بدون mutation |
| authorization | operation یا target خارج از scope | رد؛ بدون mutation |
| validation | schema/hash/version نامعتبر | رد؛ بدون mutation |
| replay | nonce تکراری یا پیام منقضی | رد؛ ثبت Audit حداقلی |
| fencing | generation قدیمی | رد؛ بدون mutation |
| conflict | commandId یکسان با hash متفاوت | رد قطعی و Audit |
| rate_limited | محدودیت محافظتی Provider | retry فقط طبق سیاست و با همان command |
| unavailable | سرویس موقتاً در دسترس نیست | وضعیت نامعلوم/قابل retry طبق مرحله اجرا |
| timeout | پاسخ نهایی نرسیده | uncertain؛ سپس readback |
| internal | خطای داخلی با نتیجه نامعلوم | uncertain؛ بدون ادعای شکست قطعی |

خطا نباید Secret، کلید، credential، UUID خام مشتری، payload اتصال یا جزئیات حساس داخلی را در پاسخ یا log افشا کند.

## ۱۱. Reconciliation و بازیابی

1. Control Plane command و intent را پیش از dispatch پایدار ثبت می‌کند.
2. اگر پاسخ نهایی دریافت نشد، command به uncertain می‌رود.
3. همان commandId و hash برای پرس‌وجوی وضعیت و retry مجاز استفاده می‌شود.
4. Provider باید نتیجه پایدار command را یا وضعیت صریح عدم اجرا را ارائه کند.
5. Control Plane با assignment.read و تطبیق target/generation، وضعیت واقعی را می‌خواند.
6. تناقض میان پاسخ، event و readback به unresolved می‌رود و تخصیص جدید مرتبط را fail closed می‌کند.
7. فقط شواهد معتبر و transition پایدار اجازه خروج از uncertain را می‌دهند.
8. event دیررس با sequence قدیمی نمی‌تواند وضعیت جدیدتر را عقب‌گرد دهد.
9. بازیابی Provider نباید خودکار به active شدن منجر شود؛ health، capacity، key status و reconciliation باید دوباره تأیید شوند.
10. عملیات Provider هیچ‌گاه به‌تنهایی وضعیت Grant، Gate ticket، Coordinator slot یا Subscription را نهایی نمی‌کند.

## ۱۲. چرخش و لغو کلید

- کلیدها versioned و دارای keyId هستند.
- چرخش عادی می‌تواند بازه هم‌پوشانی کنترل‌شده داشته باشد؛ فقط کلیدهای صریحاً مجاز در همان بازه پذیرفته می‌شوند.
- کلید جدید باید پیش از استفاده ثبت و از مسیر امن تأیید شود.
- کلید لغوشده بلافاصله از اعتبار خارج می‌شود؛ پیام‌های امضاشده با آن حتی اگر قبلاً صادر شده باشند، طبق سیاست revoke رد می‌شوند.
- در رخداد افشای کلید یا compromise حساب، پذیرش فرمان‌های جدید برای scope آسیب‌دیده فوراً بسته می‌شود.
- چرخش کلید نباید هویت Provider دیگر یا کلید Control Plane را تغییر دهد.
- رفتار اتصال‌های موجود پس از رخداد امنیتی مستقل از Gate closure و نیازمند شواهد terminal است.

## ۱۳. Audit و حریم خصوصی

Audit امنیتی حداقل این موارد را ثبت می‌کند:
- زمان، نوع پیام و operation؛
- هویت سرویس و keyId؛
- Provider/Worker scope مستعار؛
- commandId/correlationId؛
- نتیجه اعتبارسنجی و کد وضعیت؛
- fencing generation و sequence؛
- hash بدنه، نه محتوای حساس بدنه؛
- transition و مرجع readback/reconciliation.

موارد زیر نباید در log یا Audit ثبت شوند:
- Secret خام یا private key؛
- credential اتصال یا payload پیکربندی؛
- ایمیل، نام یا شناسه هویتی مشتری؛
- Wallet، مبلغ پرداخت و داده مالی؛
- UUID خام مشتری؛
- محتوای ترافیک یا payload شبکه.

## ۱۴. آزمون‌های پذیرش اجباری پیش از پیاده‌سازی

### ۱۴.۱ رمزنگاری و canonicalization
- fixture مستقل برای request، response و event؛
- تغییر هر فیلد امنیتی باعث شکست امضا شود؛
- canonicalization برای ترتیب کلیدها، Unicode، null/absent و اعداد deterministic باشد؛
- سازگاری الگوریتم با Runtime واقعی Worker اثبات شود؛
- کلید نامعتبر، لغوشده یا خارج از بازه رد شود.

### ۱۴.۲ احراز هویت و مجوز
- Provider A نتواند به Worker یا command namespace مربوط به B دسترسی یابد؛
- Control Plane فقط operationهای allowlistشده را اجرا کند؛
- caller عمومی، Telegram و مشتری نتوانند RPC داخلی را فراخوانی کنند؛
- تغییر target یا providerId در پیام امضاشده باعث رد شود.

### ۱۴.۳ idempotency و replay
- retry با commandId/hash یکسان اثر دوم ایجاد نکند؛
- commandId یکسان با hash متفاوت رد شود؛
- nonce تکراری رد شود؛
- پیام منقضی یا دیررس پذیرفته نشود؛
- restart بین ثبت command و اجرای effect موجب اجرای تکراری نشود.

### ۱۴.۴ fencing و ترتیب
- generation قدیمی رد شود؛
- پاسخ دیررس generation قدیمی وضعیت جدیدتر را تغییر ندهد؛
- دو mutation هم‌زمان برای یک target ترتیب قطعی و durable داشته باشند؛
- scopeهای مستقل Provider/Worker به یکدیگر سرایت نکنند.

### ۱۴.۵ نتیجه نامعلوم و بازیابی
- timeout قبل از اجرا، حین اجرا و پس از اجرای واقعی؛
- قطع ارتباط پس از effect و پیش از response؛
- readback با نتیجه متناقض؛
- event تکراری، دیررس و sequence gap؛
- revoke هنگام وجود اتصال فعال؛
- key rotation/revocation در حضور command در حال اجرا؛
- اطمینان از اینکه هیچ وضعیت uncertain به موفقیت یا شکست فرضی تبدیل نمی‌شود.

### ۱۴.۶ جداسازی تجاری و چرخه اتصال
- Provider نتواند Subscription، Wallet، Grant یا Quota Ledger را تغییر دهد؛
- Provision نتواند Grant یا Coordinator reservation بسازد؛
- Revoke/Drain نتواند بدون terminal evidence منابع Coordinator یا Quota را آزاد کند؛
- Gate closure تنها admission جدید را متوقف کند و رفتار اتصال‌های موجود مستقل باقی بماند؛
- گزارش Usage به‌تنهایی settlement نهایی ایجاد نکند.

## ۱۵. مواردی که عمداً هنوز عددگذاری نشده‌اند

این سند برای جلوگیری از جعل قطعیت، هیچ مقدار عددی را حدس نمی‌زند. موارد زیر باید پیش از implementation در policy versioned و testable تثبیت شوند:

- حداکثر clock skew و عمر پیام؛
- مدت اعتبار command و پنجره nonce/replay؛
- مدت نگهداری deduplication و command history؛
- محدودیت اندازه پیام و payload؛
- نرخ مجاز درخواست و backoff؛
- retention رویدادهای usage/health/capacity؛
- فاصله health probe و stale threshold؛
- sequence gap recovery و حداکثر تأخیر گزارش؛
- تعداد کلیدهای هم‌زمان در rotation overlap؛
- timeoutهای هر operation و زمان escalation.

این مقادیر باید از آزمون Runtime، شرایط شبکه، نیاز بازیابی و اندازه‌گیری واقعی استخراج شوند؛ نه از اعداد قراردادی بدون شواهد.

## ۱۶. دروازه‌های لازم پیش از اجرای فنی

پیش از هر پیاده‌سازی باید این خروجی‌ها آماده و بازبینی شوند:

1. JSON Schema دقیق request/response/event برای هر operation.
2. canonicalization و cryptographic test vectors مستقل.
3. اثبات سازگاری الگوریتم امضا با Runtime واقعی Cloudflare Worker.
4. مدل durable nonce/replay و command journal با رفتار crash/restart مشخص.
5. مدل Registry کلید عمومی، keyId، rotation و revocation.
6. ماتریس authorization برای هر هویت، operation و target.
7. مدل fencing و scope نسل برای Provider/Worker/Assignment.
8. سیاست عددی versioned برای زمان، retention، retry و rate limit.
9. تست‌های integration و fault-injection مستقل از production.
10. بررسی مرزهای G1 تا G7 و D1 تا D10 با قرارداد نهایی.

تا زمان عبور از این دروازه‌ها، قرارداد فقط طراحی است و نباید به‌عنوان API اجرایی یا مجوز ساخت Secret/Binding/Route تلقی شود.

## ۱۷. مرز ایمنی و وضعیت

- این سند فقط قرارداد معماری و طرح آزمون را تعریف می‌کند.
- هیچ runtime، route، DDL، migration، binding، secret، scheduler، queue یا workflow عملیاتی تغییر نمی‌کند.
- هیچ Cloudflare Account یا Resource ایجاد، ویرایش، حذف یا deploy نمی‌شود.
- حساب توسعه و منابع سایر پروژه‌ها دست‌نخورده باقی می‌مانند.
- حساب مستقل Control Production و Providerها هنوز منابع آینده‌اند و ایجاد نشده فرض نمی‌شوند.
- هیچ PR ادغام نمی‌شود؛ این تغییر باید Draft/open/unmerged باقی بماند.
