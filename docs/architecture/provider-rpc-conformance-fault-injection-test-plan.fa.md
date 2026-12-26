# برنامه آزمون انطباق و تزریق خطای Provider RPC v1

وضعیت: سند طراحی و آزمون؛ غیر اجرایی  
دامنه: تکمیل معیارهای پذیرش قرارداد Provider RPC، دو Command Journal، fencing و بازیابی چندسیستمی  
وابستگی: PR110 و تصمیم‌های مصوب D1 تا D10 و G1 تا G7  
محدودیت: این سند مجوز پیاده‌سازی، تغییر Runtime، DDL، Migration، Binding، Secret، Route، Scheduler، Queue، Workflow، منبع Cloudflare، استقرار، فعال‌سازی Production یا Merge نیست.

## 1. هدف و اصول آزمون

این برنامه باید پیش از هر پیاده‌سازی ثابت کند که Control Plane و Provider در برابر تکرار، پاسخ گم‌شده، تأخیر، خرابی ذخیره‌سازی، فرمان قدیمی، تغییر کلید و ناسازگاری Readback رفتار fail-closed و قابل بازیابی دارند.

اصول غیرقابل مذاکره:

1. هیچ timeout به‌تنهایی اثبات موفقیت، شکست یا نبود اثر نیست.
2. Nonce Replay Store، Provider Command Journal و Control Plane Command Journal سه مرجع مستقل با مسئولیت‌های متفاوت‌اند.
3. ثبت intent باید پیش از dispatch باشد؛ Provider نیز باید پیش از اثر، claim پایدار و یکتا ثبت کند.
4. نتیجه موفق فقط با تطبیق هویت، commandId، payloadHash، target، operation، fencing tuple و Readback معتبر پذیرفته می‌شود.
5. هر حالت نامعلوم تا زمان شواهد authoritative نامعلوم می‌ماند؛ آزادسازی ظرفیت یا اعتباردهی مجدد ممنوع است.
6. آزمون‌ها باید بدون استفاده از حساب یا منابع Cloudflare واقعی و با fixtureهای مستقل اجرا شوند.
7. تست سازگاری رمزنگاری در محیط Vitest/Worker، جای آزمون نسخه واقعی Runtime و محدودیت‌های deployment را نمی‌گیرد.

## 2. واحدهای آزمون و مرز Authority

| مؤلفه | چیزی که باید اثبات کند | چیزی که اثبات نمی‌کند |
|---|---|---|
| HTTP nonce replay store | عدم پذیرش مجدد nonce در محدوده هویت/مخاطب/کلید | نتیجه اجرای command |
| Provider Command Journal | claim یکتا، تاریخچه تغییرناپذیر و نتیجه محلی اثر | ثبت نتیجه در Control Plane |
| Control Plane Command Journal | intent، dispatch، پذیرش و orchestration | وضعیت واقعی Provider یا DO دیگر |
| Provider operation readback | وضعیت واقعی منبع تحت اختیار Provider | Settlement در Quota Ledger |
| Admission Gate | ترتیب‌دادن تغییرات مجاز admission | پایان اتصال موجود یا آزادسازی منابع |
| Worker Coordinator | رزرو/آزادسازی slot اتصال با شواهد معتبر | تسویه Grant |
| Quota Ledger | Grant، مصرف و settlement در محدوده Authority خودش | وضعیت Provider یا slot Coordinator |
| D1 projection / Outbox | انتشار و همگرایی projection | authority برای وضعیت Durable Object |

## 3. قرارداد مشترک Fixture

هر تست باید fixture مشخص و مستقل برای موارد زیر داشته باشد:

- providerId، cloudflareAccountId ساختگی، workerId و sourceInstanceId؛
- keyId و نسخه کلید عمومی/خصوصی آزمایشی؛
- commandId، payloadHash، nonce و timestamp؛
- providerSecurityEpoch، workerLifecycleGeneration و assignmentGeneration؛
- operation، target و immutable command envelope؛
- وضعیت اولیه و نهایی Journalها و Readback؛
- fault point و ترتیب دقیق رخدادها.

هیچ fixture نباید حاوی شناسه، کلید، Secret، ایمیل، نام حساب یا داده واقعی مشتری باشد. تست‌ها باید deterministic باشند و با اجرای مجدد، نتیجه یکسان بدهند.

## 4. آزمون‌های امضای درخواست و احراز هویت

| ID | سناریو | انتظار |
|---|---|---|
| AUTH-01 | امضای معتبر با audience و key فعال | پذیرش احراز هویت؛ ادامه به Authorization |
| AUTH-02 | تغییر یک بایت از body پس از امضا | رد؛ بدون اثر |
| AUTH-03 | تغییر method یا path/query | رد؛ بدون اثر |
| AUTH-04 | audience متعلق به Worker دیگر | رد؛ عدم wildcard |
| AUTH-05 | keyId ناشناخته یا revoked | رد؛ ثبت audit بدون Secret |
| AUTH-06 | timestamp خارج از clock-skew مجاز | رد |
| AUTH-07 | nonce تکراری برای همان tuple | رد به‌عنوان replay |
| AUTH-08 | nonce یکسان در Provider یا audience مستقل | مطابق namespace مستقل؛ عدم تداخل |
| AUTH-09 | Content-Type غیر از مقدار دقیق قرارداد | رد پیش از parse اثرگذار |
| AUTH-10 | فیلد identity در body با Registry ناسازگار | رد پس از اعتبارسنجی امضا و قبل از اثر |
| AUTH-11 | امضا با الگوریتم یا نسخه قرارداد downgrade‌شده | رد؛ بدون fallback خاموش |
| AUTH-12 | Replay Store unavailable | fail-closed؛ هیچ عملیات انجام نشود |

## 5. آزمون Authorization و محدوده اختیار

- Provider فقط مجاز به عملیات روی Provider، Worker، Source و Assignmentهای ثبت‌شده در Registry خودش است.
- Provider RPC مجاز به تغییر Subscription، Wallet، Grant، Quota Ledger، Admission Gate یا Worker Coordinator نیست.
- Worker-scoped operation باید Worker target دقیق داشته باشد.
- عملیات Assignment باید پیوند معتبر Assignment → Provider/Worker و assignmentGeneration را بررسی کند.
- Provider A نباید با کلید، commandId یا شناسه‌های Provider B عملیاتی انجام دهد.
- revoke کلید باید همان هویت و دامنه مصوب را محدود کند؛ revocation یک Provider نباید Provider مستقل را مختل کند.

| ID | سناریو | انتظار |
|---|---|---|
| AUTHZ-01 | operation مجاز و target ثبت‌شده | مجاز |
| AUTHZ-02 | operation ممنوع برای Provider | رد |
| AUTHZ-03 | target خارج از Provider | رد |
| AUTHZ-04 | Assignment متعلق به Worker دیگر | رد |
| AUTHZ-05 | generation قدیمی | رد stale |
| AUTHZ-06 | epoch امنیتی قدیمی | رد |
| AUTHZ-07 | فرمان با scope وسیع‌تر از مجوز | رد |
| AUTHZ-08 | Provider A تلاش برای خواندن/تغییر B | رد و audit |

## 6. آزمون Idempotency و دو Journal

1. همان commandId + همان payloadHash + همان operation + همان target + همان fencing tuple باید همان وضعیت/نتیجه قبلی را بازگرداند و اثر دوم نسازد.
2. همان commandId با payloadHash متفاوت باید conflict شود.
3. همان commandId با target یا operation متفاوت باید conflict شود.
4. Retry شبکه می‌تواند nonce تازه داشته باشد؛ commandId و envelope منطقی باید ثابت بمانند.
5. nonce جدید مجوز ساخت command جدید نیست.
6. درخواست readback باید request/nonce جدید داشته باشد، اما نباید command effect را دوباره dispatch کند.
7. Control Plane فقط پس از تطبیق پاسخ Provider با intent ثبت‌شده می‌تواند وضعیت orchestration را جلو ببرد.
8. ثبت Provider success بدون readback معتبر باید در حالت effect_applied_unverified یا uncertain بماند، نه succeeded.

| ID | Fault point | وضعیت مورد انتظار |
|---|---|---|
| JRN-01 | تکرار درخواست پیش از claim | فقط یک claim |
| JRN-02 | دو درخواست همزمان با commandId یکسان | یک برنده؛ دیگری همان نتیجه یا conflict |
| JRN-03 | همان ID با hash متفاوت | conflict پایدار |
| JRN-04 | crash پس از claim و قبل از effect | recoverable؛ بدون اجرای موازی |
| JRN-05 | crash پس از effect و قبل از ثبت نتیجه | uncertain؛ readback قبل از retry |
| JRN-06 | crash پس از Provider success و قبل از پاسخ HTTP | retry نتیجه قبلی؛ بدون اثر دوم |
| JRN-07 | پاسخ Provider با target اشتباه | رد پاسخ؛ CP uncertain |
| JRN-08 | Provider Journal در دسترس نیست | fail-closed؛ عدم dispatch اثر |
| JRN-09 | CP Journal در دسترس نیست | عدم dispatch |
| JRN-10 | تاریخچه Journal ناقص یا ناسازگار | توقف و reconciliation؛ نه حدس |

## 7. آزمون Readback بر اساس نوع عملیات

Readback باید از مرجع authoritative همان عملیات بیاید و هویت و fencing را همراه وضعیت اثبات کند.

| عملیات | شواهد لازم برای success | حالت غیرقابل قبول |
|---|---|---|
| Provider describe | Provider ID و security epoch مطابق Registry | پاسخ cache قدیمی یا بدون هویت |
| Worker describe | Worker ID، Provider ID و lifecycle generation مطابق | نام Worker به‌تنهایی |
| capability | نسخه capability و نتیجه probe معتبر | self-report بدون آزمون لازم |
| health | مشاهده تازه و معتبر با زمان/نسخه | unknown یا stale |
| capacity | ظرفیت عملیاتی قابل اثبات با accounting mode واحد | NULL، مقدار منقضی یا دو بار شماری |
| Assignment provision | شناسه منبع و پیکربندی قابل تطبیق، بدون افشای Secret | صرفاً پاسخ موفق API |
| Assignment drain | شواهد توقف پذیرش جدید در محدوده target | timeout یا پاسخ خالی |
| Assignment revoke | شواهد وضعیت revoke در منبع authoritative | حذف projection یا timeout |
| usage report | sequence، شناسه منبع، dedupe و حدود داده معتبر | گزارش تکراری/قدیمی/ناقص |

طبقه‌بندی‌های مجاز Readback: matching، absent_authoritative، present_conflict، present_unverifiable، stale، incomplete و unavailable.

absent_authoritative فقط زمانی مجاز است که منبع authoritative عملیات، نبود اثر را به‌طور قطعی اثبات کند. نبود رکورد در D1 projection یا Outbox چنین اثباتی نیست.

## 8. آزمون تغییر کلید و بازیابی امنیتی

- کلید جدید باید پیش از استفاده در Registry ثبت و با keyId/version مشخص شود.
- overlap چرخش کلید باید محدود، صریح و قابل audit باشد.
- کلید revoked فوراً برای درخواست‌های جدید رد شود.
- فرمانی که با کلید قدیمی امضا شده، با retry یا clock skew احیا نشود.
- چرخش کلید نباید commandId، payloadHash یا fencing tuple را تغییر دهد.
- رخداد compromise باید admission جدید را در محدوده Provider/Worker مربوطه ببندد؛ دامنه سایر Providerها مستقل بماند.
- اگر terminate کردن اتصال موجود اجرا شد، settlement Grant و آزادسازی Coordinator فقط با evidence مستقل همان Authority انجام شود.

## 9. آزمون هم‌کاری با Admission Gate و Assignment Lifecycle

این بخش فقط مرزهای integration را می‌آزماید و Gate یا Provider را به مرجع مشترک تبدیل نمی‌کند.

1. Lifecycle intent در Control Plane ثبت می‌شود.
2. Admission Gate اشتراک مربوطه بسته و ticketهای قبلی resolve می‌شوند.
3. وضعیت نامعلوم Gate مانع پیشروی mutation است.
4. Provider drain/revoke فقط با command journal و target/fencing معتبر dispatch می‌شود.
5. پاسخ Provider به‌تنهایی Gate را باز نمی‌کند و Grant/Coordinator را settle نمی‌کند.
6. Assignment جدید فقط پس از fencing منبع قبلی و اثبات تخصیص معتبر قابل پذیرش است.
7. برای هر Subscription متأثر از خرابی Worker، پیشرفت fan-out جداگانه ثبت می‌شود؛ شکست یک مورد نباید به‌عنوان تکمیل کل fan-out گزارش شود.
8. Gate closure یا Provider timeout هرگز evidence پایان اتصال موجود محسوب نمی‌شود.

## 10. Fault-injection matrix سرتاسری

| ID | نقطه قطع/خرابی | رفتار الزامی |
|---|---|---|
| FI-01 | قبل از CP intent commit | هیچ dispatch |
| FI-02 | پس از CP intent و پیش از dispatch | resume همان command |
| FI-03 | پس از ارسال و پیش از دریافت Provider | CP uncertain؛ reconcile |
| FI-04 | پس از Provider claim و پیش از effect | claim یکتا؛ بازیابی کنترل‌شده |
| FI-05 | پس از effect و پیش از Provider journal result | readback؛ عدم اجرای کورکورانه مجدد |
| FI-06 | پس از Provider result و پیش از HTTP response | پاسخ idempotent |
| FI-07 | پاسخ HTTP موفق ولی CP write شکست بخورد | CP uncertain؛ readback |
| FI-08 | Readback unavailable | باقی‌ماندن uncertain |
| FI-09 | Readback conflict با intent | توقف؛ بررسی انسانی/اصلاح کنترل‌شده |
| FI-10 | Outbox تکراری یا خارج از ترتیب | projection idempotent؛ authority تغییر نمی‌کند |
| FI-11 | D1 projection عقب‌مانده | عدم نتیجه‌گیری درباره DO/Provider |
| FI-12 | Admission Gate ticket نامعلوم | lifecycle barrier بسته می‌ماند |
| FI-13 | Provider key revoke همزمان با command | fencing/auth تصمیم‌گیر؛ اثر نامعلوم reconcile شود |
| FI-14 | Worker generation تغییر کرده | فرمان قدیمی stale و رد |
| FI-15 | Provider Account boundary compromise | فقط همان Provider در admission جدید مسدود |
| FI-16 | یکی از Subscriptionها در fan-out شکست بخورد | partial progress صریح؛ بقیه مستقل |
| FI-17 | گزارش usage تکراری یا sequence gap | dedupe/hold؛ بدون مصرف دوباره |
| FI-18 | Coordinator آزادسازی را تأیید نکرده | ظرفیت/slot آزاد فرض نشود |
| FI-19 | Quota Ledger settlement نامعلوم | Grant و reservation آزاد فرض نشوند |
| FI-20 | Worker حذف شده ولی terminal evidence نداریم | وضعیت uncertain؛ حذف منبع معادل پایان اثبات‌شده نیست |
| FI-21 | ساعت دو سرویس از حد مجاز خارج شود | درخواست جدید رد؛ بدون تمدید عمر command |
| FI-22 | Registry یا key metadata ناقص باشد | fail-closed |
| FI-23 | فرمان دستی superseding در حین uncertain | ممنوع مگر با evidence، fencing بالاتر و ثبت رابطه supersedes |
| FI-24 | replay store و command journal یکی فرض شوند | تست باید این خطای طراحی را آشکار و رد کند |

## 11. معیارهای پذیرش

یک implementation آینده فقط زمانی از این برنامه عبور می‌کند که:

- تمام AUTH، AUTHZ، JRN و FIهای لازم با نتیجه deterministic اجرا شوند؛
- هیچ مسیر مثبت بدون Readback authoritative موفق تلقی نشود؛
- هیچ مسیر retry باعث اثر تکراری نشود؛
- هیچ stale generation یا revoked key پذیرفته نشود؛
- Unknown در تمام مرزهای بین‌سیستمی حفظ شود؛
- Provider مستقل نتواند به منابع Provider دیگر دسترسی داشته باشد؛
- تست‌ها ثابت کنند Provider RPC نمی‌تواند مستقیماً Subscription/Wallet/Grant/Gate/Coordinator را تغییر دهد؛
- audit بدون Secret، کلید خصوصی، credential، payload اتصال و شناسه خام مشتری باشد؛
- نسخه runtime، الگوریتم crypto، canonical request envelope، clock skew، replay retention و rotation behavior در target runtime واقعی جداگانه تأیید شوند؛
- نتایج تست با commit SHA، نسخه fixture، زمان اجرا و گزارش بدون داده حساس ثبت شوند.

هر شکست امنیتی، mismatch هویت/fencing، duplicate effect یا موفقیت بدون evidence، مانع پذیرش است. flaky بودن تست دلیل نادیده‌گرفتن آن نیست؛ باید علت رفع و همان سناریو دوباره اجرا شود.

## 12. مواردی که هنوز تصمیم عددی/اجرایی ندارند

این سند هیچ مقدار عددی تازه‌ای تصویب نمی‌کند. موارد زیر همچنان نیازمند اندازه‌گیری و تصمیم مستقل‌اند:

- clock-skew مجاز برای محیط واقعی؛
- nonce retention و سقف بار replay store؛
- command expiry و retention تاریخچه دو Journal؛
- دوره observation برای health/quality و آستانه‌های مبتنی بر داده؛
- cap اولیه و افزایش تدریجی ظرفیت Provider؛
- زمان‌بندی retry/backoff و سیاست escalation انسانی؛
- مدت نگهداری usage evidence و reconciliation records؛
- terminal evidence دقیق برای هر نوع revoke/drain/connection termination.

## 13. گیت‌های پیش از پیاده‌سازی

پیش از هر PR اجرایی باید جداگانه تأیید شود:

1. تطبیق قرارداد با کد واقعی و مالکیت هر state transition؛
2. تست مستقل crypto/canonicalization در Runtime هدف Cloudflare؛
3. طراحی Registry و مدل کلید با کنترل دسترسی و rotation/revocation؛
4. طراحی دو Journal و تضمین atomic claim/CAS در storage واقعی؛
5. قرارداد operation-specific Readback و authority هر مورد؛
6. طرح DDL/Migration و روش rollback/reconciliation؛
7. بررسی دقیق اثر بر منابع Cloudflare موجود و جداسازی پروژه‌های غیر VIRAN؛
8. مجوز صریح جداگانه برای اجرای هر تغییر زیرساختی، Secret، deployment یا Production.

## 14. محدوده این PR

این PR فقط این برنامه آزمون را مستند می‌کند. هیچ کد اجرایی، تست جدید، Schema، DDL، Migration، Binding، Secret، Route، Scheduler، Queue، Workflow یا منبع Cloudflare ایجاد/تغییر نمی‌دهد. PR باید Draft و باز بماند و ادغام نشود.
