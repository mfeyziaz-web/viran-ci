# نگاشت هویت Provider/Worker و دامنه Fencing در VIRAN

**وضعیت:** تصمیم طراحی پیشنهادی برای بازبینی در PR110؛ مبتنی بر ممیزی read-only Source و اسناد موجود در commit مبنای PR110.  
**دامنه:** نگاشت هویت چندحسابی، audience، Registry و scope نسل‌های fencing.  
**محدودیت:** این سند فقط طراحی است؛ هیچ Runtime، تست، JSON Schema اجرایی، DDL، Migration، Binding، Secret، Route، Scheduler، Workflow، منبع Cloudflare یا Deployment تغییر نمی‌دهد.

## ۱. نتیجه کوتاه

مدل پیشنهادی باید چهار مفهوم را مستقل نگه دارد:

1. **Provider**: مرز مالکیت/اعتماد یک Cloudflare Account که برای VIRAN تأیید شده است.
2. **Worker**: یک Worker مشخص در همان Provider Account؛ هویت، capability، health، ظرفیت و lifecycle مستقل دارد.
3. **Source Instance**: هویت یک استقرار منطقی Data Plane روی Worker؛ کلید و lifecycle رمزنگاری مختص همان استقرار دارد.
4. **Assignment**: تخصیص تجاری یک Subscription به یک Worker؛ نسل و lifecycle مستقل دارد و شناسه آن برای Provider مستعار است.

این چهار مفهوم قابل جایگزینی با هم نیستند. خصوصاً Source Instance شناسه Provider نیست و Worker ID نیز شناسه Account یا Assignment نیست.

## ۲. شواهد فعلی مخزن

### ۲.۱ مدل تجاری/زیرساخت

سند ERD موجود این روابط را تعریف می‌کند:

- Cloudflare Account دارای چند Worker است.
- Worker دارای چند Worker Assignment تاریخی است.
- Assignment به Subscription و Worker متصل است و account_id را نیز برای تضمین تطبیق مالکیت نگه می‌دارد.
- Assignment دارای generation افزایشی در محدوده Subscription است.
- قید ترکیبی Worker/Account مانع اتصال Assignment به Worker متعلق به Account دیگر می‌شود.

بنابراین ساختار پایه برای تفکیک Account و Worker در مدل تجاری از قبل تعریف شده است؛ اما این به‌تنهایی Provider Registry عملیاتی یا RPC authorization را کامل نمی‌کند.

### ۲.۲ Registry فعلی Source Instance

تابع موجود `beginDataPlaneSourceEnrollment` ورودی‌های `accountId`، `workerId` و `sourceInstanceId` را جداگانه دریافت می‌کند. قرارداد هویت Source نیز تصریح می‌کند:

- Source Instance به یک استقرار مشخص تعلق دارد.
- دو Worker یا دو Account مستقل نباید Source Instance یا کلید خصوصی مشترک داشته باشند.
- Source Instance باید از Registry مرکزی resolve شود؛ مقدار ارسالی در payload مدرک اعتماد نیست.
- کلیدهای Source دارای keyId و keyVersion مستقل‌اند.

نتیجه: این Registry می‌تواند الگوی پایه برای اتصال Worker deployment به کلید امضای اختصاصی آن باشد؛ اما خودش Provider Registry یا command authorization چندحسابی نیست.

### ۲.۳ محدودیت احراز هویت Provisioner فعلی

تابع فعلی درخواست را به این موارد متصل می‌کند:

- `provisionerId`
- `audienceWorkerId`
- `keyId`
- HTTP method و path/query
- timestamp و nonce
- SHA-256 بدنه خام

Verifier نیز `expectedProvisionerId` و `expectedAudienceWorkerId` را از تنظیمات مورد اعتماد می‌گیرد و با مقادیر درخواست تطبیق می‌دهد.

این primitive برای یک مقصد Worker دقیق طراحی شده است. `provisionerId` به‌تنهایی هویت Provider نیست و `audienceWorkerId` نیز نباید به یک شناسه عمومی برای تمام Workerهای Provider تبدیل شود.

## ۳. مدل هویت پیشنهادی

### ۳.۱ Provider ID

- یک شناسه داخلی و immutable در VIRAN برای هر Provider Account.
- یک Provider به دقیقاً یک Cloudflare Account تأییدشده نگاشت می‌شود.
- Cloudflare Account ID به‌عنوان داده خارجی/مالکیت نگهداری می‌شود، نه جایگزین Provider ID در همه پیام‌ها.
- Provider ID از payload فرستنده به‌عنوان اثبات هویت پذیرفته نمی‌شود؛ گیرنده آن را با Registry و هویت رمزنگاری‌شده caller/target تطبیق می‌دهد.
- در MVP فقط Accountهای تحت مالکیت یا اختیار مدیریتی تأییدشده مطابق D1 ثبت می‌شوند.

### ۳.۲ Worker ID

- هر Worker در VIRAN یک شناسه داخلی مستقل دارد و دقیقاً به یک Provider ID متصل است.
- Worker ID، Provider ID را از Registry resolve می‌کند؛ هیچ Worker نباید بتواند با تغییر providerId در body به Provider دیگر منتسب شود.
- عملیات Worker-scoped باید Worker ID دقیق را target کند.
- چند Worker زیر یک Provider، audience مشترک یا کلید خصوصی مشترک ندارند.

### ۳.۳ Source Instance و کلیدها

- هر Source Instance به یک deployment مشخص از Data Plane روی یک Worker متصل می‌ماند.
- یک Worker می‌تواند در طول زمان Source Instanceهای تاریخی داشته باشد؛ اما در هر لحظه فقط Sourceهای مجاز/فعال مطابق Registry برای گزارش یا پاسخ پذیرفته می‌شوند.
- کلید خصوصی Source Instance در همان محیط Worker باقی می‌ماند؛ کلید خصوصی میان Workerها یا Providerها مشترک نمی‌شود.
- Source Instance فقط برای امضای پیام‌های متعلق به همان deployment است؛ اختیار مدیریتی Account یا اختیار تجاری Assignment ایجاد نمی‌کند.
- هنگام تعویض deployment یا انتقال Worker، پیوند Source Instance و کلید باید با lifecycle صریح تعلیق/ثبت/اثبات مجدد شود؛ انتقال خودکار هویت ممنوع است.

### ۳.۴ Assignment ID

- Assignment ID شناسه مستعار و غیرقابل‌حدس برای تخصیص مشتری است.
- Provider فقط Assignment ID و داده حداقلی Provision لازم را می‌بیند؛ نه Subscription ID قابل‌شناسایی، user ID، Telegram ID، Wallet یا مبلغ.
- Assignment در Control Plane به Worker و Provider متصل می‌شود.
- Provider اجازه ندارد Assignment را به Worker یا Provider دیگری منتقل کند؛ جابه‌جایی فقط با تصمیم Control Plane، fencing منبع قبلی و ساخت/فعال‌سازی Assignment معتبر جدید انجام می‌شود.

## ۴. Audience و نگاشت پیام

### ۴.۱ تصمیم طراحی پیشنهادی

برای reuse امن primitive فعلی، audience درخواست باید **یک Worker مشخص** باقی بماند، نه یک Provider Account عمومی:

- `audienceWorkerId` در لایه transport همان Worker مقصد را مشخص می‌کند.
- `providerId` و `workerId` در بدنه نسخه‌دار Provider RPC نیز حضور دارند و باید با Registry تطبیق داده شوند.
- شرط لازم: `workerId = audienceWorkerId` و Registry باید ثابت کند آن Worker عضو همان `providerId` است.
- عملیات سطح Provider، اگر در آینده لازم شد، نباید با audience مبهم یا wildcard اجرا شود؛ یا باید از یک endpoint/service identity سطح Provider با قرارداد جداگانه استفاده کند، یا به مجموعه‌ای از عملیات Worker-scoped تبدیل شود. MVP به عملیات مبهم Account-wide نیاز ندارد.

این روش باعث می‌شود درخواست امضاشده برای Worker A در Worker B قابل replay یا استفاده مجدد نباشد و در عین حال یک Provider بتواند چند Worker داشته باشد.

### ۴.۲ هویت دو طرف و جهت امضا

- Control Plane یک service identity مستقل دارد و با کلید خصوصی مختص محیط خودش درخواست‌ها را امضا می‌کند.
- هر Worker Provider فقط کلید عمومی Control Plane مجاز را برای اعتبارسنجی caller می‌پذیرد؛ اعتماد باید به Provider/Worker/operation scope محدود شود.
- پاسخ Worker با کلید امضای مختص Source Instance/Worker امضا می‌شود؛ Control Plane آن را با Registry فعال همان Worker و Source Instance بررسی می‌کند.
- کلیدهای Workerهای مختلف حتی در یک Provider مشترک نیستند.
- کلیدهای Provider A هیچ اعتباری برای Provider B ندارند.
- هویت Control Plane، هویت Provisioner موجود، Source Instance و Cloudflare Management API Token چهار مفهوم جدا هستند. هرگونه reuse از Provisioner موجود فقط پس از اثبات اینکه همان سرویس واقعاً Control Plane مجاز است و کلید/مجوز آن scope صحیح دارد قابل قبول است؛ در غیر این صورت identity مستقل Control Plane لازم است.

### ۴.۳ چرا Provider ID در body کافی نیست؟

چون body قبل از احراز هویت فقط داده غیرقابل‌اعتماد است. حتی اگر امضاشده باشد، باید پس از Verify با audience و Registry تطبیق داده شود. وجود providerId در body نباید به caller اجازه انتخاب کلید، حساب یا مجوز دلخواه بدهد.

## ۵. Registry mapping و قواعد resolve

مدل مفهومی Registry باید حداقل این زنجیره را قابل resolve کند:

`Provider ID → Cloudflare Account ID → Worker ID → Source Instance ID → active keyId/keyVersion`

و برای عملیات تخصیص:

`Assignment ID → Provider ID + Worker ID + Assignment generation + lifecycle`

قواعد امنیتی:

1. Resolve هویت فقط از Registry مورد اعتماد انجام می‌شود؛ payload صرفاً selector است.
2. هر Worker دقیقاً به یک Provider متصل است؛ انتقال بین Providerها یک عملیات lifecycle/audit مستقل است.
3. Source Instance به یک Worker/deployment مشخص متصل است؛ کلید آن به Worker دیگر قابل انتقال نیست.
4. Assignment باید در Control Plane به Worker/Provider دقیق متصل باشد و Provider فقط همان target را می‌تواند mutate کند.
5. Provider suspended/revoked، Worker خارج از allowlist، Source غیرفعال یا key revoked باعث رد درخواست جدید می‌شود.
6. وضعیت Health/Capacity از وضعیت رمزنگاری هویت جداست؛ امضای معتبر، Worker سالم یا ظرفیت آزاد را اثبات نمی‌کند.
7. Registry miss، تعارض Account/Worker، چند تطبیق، کلید مبهم یا داده stale باید fail closed کند.

## ۶. Fencing: یک شمارنده سراسری کافی نیست

Fencing باید scope متناسب با اثر عملیات داشته باشد. استفاده از یک عدد واحد برای تمام Providerها و Workerها هم جداسازی را تضعیف می‌کند و هم بی‌جهت عملیات مستقل را به هم وابسته می‌سازد.

### ۶.۱ سه نسل مستقل

| نسل | Scope | افزایش در چه رویدادی | کاربرد |
|---|---|---|---|
| `providerSecurityEpoch` | یک Provider | رخداد امنیتی Account/Provider، تعویض مرز اعتماد یا revoke سراسری همان Provider | رد تمام فرمان‌های قدیمی آن Provider پس از fencing امنیتی |
| `workerLifecycleGeneration` | یک Worker | تعویض deployment/credential مؤثر، drain/recommission، انتقال مالکیت یا lifecycle transition مؤثر بر مجوز Worker | رد فرمان‌های قدیمی همان Worker |
| `assignmentGeneration` | یک Assignment/Subscription history | ایجاد نسل جدید Assignment یا تغییر binding تخصیص که اجازه ترافیک/Provision را عوض می‌کند | جلوگیری از اثر فرمان قدیمی روی تخصیص قدیمی یا تخصیص جایگزین |

این نسل‌ها monotonic و durable هستند. هیچ‌کدام از timestamp یا ترتیب دریافت پیام مشتق نمی‌شوند.

### ۶.۲ Tuple اجباری برای Assignment mutation

فرمان‌های `assignment.provision`، `assignment.revoke` و هر mutation مختص Assignment باید tuple زیر را حمل کنند:

`(providerSecurityEpoch, workerLifecycleGeneration, assignmentGeneration)`

گیرنده باید هر سه مقدار را با Registry و وضعیت durable محلی تطبیق دهد:

- هر مقدار پایین‌تر از نسل جاری مربوطه: رد به‌عنوان stale/fenced.
- مقدار برابر: فقط retry همان commandId و payloadHash مجاز است؛ command مستقل با نسل برابر مجاز نیست.
- مقدار بالاتر: صرفاً به‌دلیل بزرگ‌تر بودن پذیرفته نمی‌شود؛ باید از Control Plane مجاز صادر شده و transition متناظر در Registry/command journal معتبر باشد.
- اختلاف نسل‌ها یا نامعلوم بودن آخرین نسل: fail closed و reconciliation؛ هیچ حدس یا reset خودکار مجاز نیست.

### ۶.۳ Scope عملیات غیر Assignment

- Worker drain، health probe یا تغییر lifecycle Worker از `providerSecurityEpoch + workerLifecycleGeneration` استفاده می‌کند.
- عملیات امنیتی Provider-wide از `providerSecurityEpoch` استفاده می‌کند و به‌صورت fan-out کنترل‌شده به Workerهای آن Provider اعمال می‌شود.
- عملیات Provider-wide نباید نسل Workerهای مستقل را بدون نیاز تغییر دهد؛ برای هر Worker باید پیشرفت fan-out و نتیجه آن جدا ثبت شود.
- گزارش Health/Capacity/Usage باید علاوه بر امضای معتبر، به Source Instance، Worker و sequence خود مقید باشد؛ sequence گزارش جایگزین fencing فرمان mutation نیست.

### ۶.۴ پیوند با Assignment موجود

ERD فعلی `worker_assignments.generation` را در محدوده Subscription افزایشی تعریف کرده است. این مقدار می‌تواند مؤلفه Assignment نسل باشد، اما به‌تنهایی Provider security epoch یا Worker lifecycle generation را پوشش نمی‌دهد. نباید معنای ستون فعلی را بی‌صدا تغییر داد یا آن را به‌عنوان fencing کامل RPC فرض کرد.

## ۷. مسیر اعتبارسنجی درخواست

ترتیب پیشنهادی قبل از هر اثر جانبی:

1. محدودیت اندازه، method، path، content type و ساختار transport.
2. Verify امضای Control Plane با کلید عمومی مورد اعتماد Worker.
3. بررسی freshness، nonce و replay store در scope هویت + audience Worker + keyId.
4. parse و اعتبارسنجی envelope نسخه‌دار؛ payload hash از بایت خام transport حفظ می‌شود.
5. تطبیق audienceWorkerId با workerId داخل body.
6. resolve کردن Worker → Provider از Registry؛ رد هرگونه اختلاف providerId.
7. بررسی lifecycle Provider، Worker، Source و key.
8. بررسی operation allowlist و مجوز caller برای همان Provider/Worker/Assignment.
9. بررسی commandId + payloadHash در command journal؛ duplicate یکسان به همان نتیجه/status هدایت شود، hash متفاوت رد شود.
10. بررسی expiresAt فرمان؛ timestamp/nonce درخواست HTTP جایگزین expiresAt فرمان نیست.
11. بررسی tuple fencing مناسب operation.
12. ثبت durable claim/transition پیش از effect و سپس اجرای handler؛ outcome نامعلوم وارد reconciliation می‌شود.

ترتیب دقیق command journal در برابر claim نسل باید در طراحی تراکنش و تست رقابت نهایی شود؛ اما هیچ اثر جانبی نباید پیش از احراز هویت، مجوز، Registry resolve و fencing انجام شود.

## ۸. پاسخ‌ها و گزارش‌های Provider

- پاسخ باید با هویت Worker/Source Instance واقعی امضا شود و به commandId، correlationId، target Worker و hash درخواست متصل باشد.
- پاسخ Provider A برای Provider B معتبر نیست؛ پاسخ Worker A برای Worker B معتبر نیست.
- پاسخ signed فقط اصالت پیام را اثبات می‌کند، نه موفقیت اثر خارجی؛ برای mutationهای حساس readback مستقل لازم است.
- گزارش usage یا lifecycle از Provider نباید مستقیماً Grant را settle کند یا ظرفیت Coordinator را آزاد کند.
- sequence گزارش‌ها در scope Source Instance/Worker تعریف می‌شود؛ gap، تکرار متناقض یا Source revoked موجب quarantine/reconciliation است.

## ۹. سناریوهای تست پذیرش طراحی

- یک Provider با دو Worker؛ درخواست برای Worker A با audience یا body متعلق به Worker B رد شود.
- جعل providerId در body با امضای معتبر برای Worker A رد شود، اگر Registry Worker A را به Provider دیگری متصل می‌کند.
- کلید Source Instance یک Worker برای Worker دیگر رد شود.
- کلید Provider A برای Provider B رد شود.
- Provision با Assignment generation قدیمی پس از ساخت Assignment جدید هیچ اثر نداشته باشد.
- فرمان قدیمی Worker پس از افزایش workerLifecycleGeneration رد شود.
- کلید یا Account compromise با افزایش providerSecurityEpoch فرمان‌های قبلی تمام Workerهای همان Provider را fenced کند؛ Providerهای دیگر بی‌تغییر بمانند.
- دو فرمان هم‌زمان با commandId یکسان و hash متفاوت؛ حداکثر یکی می‌تواند claim معتبر بگیرد و conflict باید audit شود.
- timeout پس از effect؛ retry همان commandId فقط status/readback را برگرداند و effect دوم نسازد.
- Registry miss یا stale generation باعث fail closed شود.
- revoke یک Worker، Workerهای مستقل همان Provider را ناخواسته revoke نکند؛ مگر رخداد امنیتی Provider-wide ثبت شده باشد.

## ۱۰. تصمیم‌های پیشنهادی و گیت‌های باقی‌مانده

برای تکمیل قرارداد طراحی، پیشنهاد می‌شود این موارد به‌عنوان قواعد طراحی پذیرفته شوند:

- Provider ID به یک Cloudflare Account تأییدشده نگاشت شود.
- Worker ID یک target مستقل زیر همان Provider باشد.
- Source Instance و کلید امضا per Worker deployment باقی بماند.
- audience transport برای تمام عملیات Worker-scoped دقیقاً همان Worker مقصد باشد؛ wildcard یا Provider-wide audience در MVP ممنوع.
- body providerId/workerId فقط پس از Verify و Registry resolve پذیرفته شود.
- fencing به‌صورت tuple سه‌سطحی Provider Security / Worker Lifecycle / Assignment Generation اعمال شود.
- Provisioner ID موجود بدون بررسی مالکیت سرویس و scope، به‌صورت خودکار معادل Control Plane identity فرض نشود.

این‌ها تصمیم‌های طراحی در این سندند و هنوز به‌معنای تصویب تغییرات اجرایی نیستند. پیش از JSON Schema نهایی باید موارد زیر تکمیل شوند:

1. تطبیق دقیق هویت Control Plane آینده با Provisioner موجود یا تعریف کلید مستقل آن.
2. تعیین منبع authoritative و lifecycle هر سه fencing generation در Registry و command journal.
3. تعیین عملیات دقیق Provider-level در برابر Worker-level؛ MVP تا آن زمان Worker-scoped باقی بماند.
4. تعریف ماتریس authorization به تفکیک operation × Provider × Worker × Assignment.
5. تعریف test vectors مستقل برای امضا، audience، target mapping، duplicate command و tuple fencing.

## ۱۱. مرز ایمنی

- فقط Source و اسناد موجود GitHub خوانده شدند.
- این سند هیچ کد یا تستی را تغییر نمی‌دهد.
- هیچ DDL، Migration، Binding، Secret، Route، Scheduler، Workflow یا Cloudflare resource ساخته/تغییر داده نشد.
- هیچ Deployment یا Production activation انجام نشد.
- PR110 باید Draft/open/unmerged باقی بماند.
