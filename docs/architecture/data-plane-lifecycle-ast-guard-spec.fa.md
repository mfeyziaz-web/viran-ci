# مشخصات AST Guard برای چرخه‌عمر Data Plane

وضعیت: پیشنهاد طراحی؛ نیازمند بازبینی پیش از پیاده‌سازی  
دامنه: فقط تحلیل ایستای کد Production در `src/`  
مبنای طراحی: شاخه `design/data-plane-lifecycle-command-authorization` و ممیزی ثبت‌شده در PR114  
محدودیت: این سند مجوز تغییر کد اجرایی، تست‌ها، Workflow، DDL، Migration، Secret، Binding، Route، Scheduler یا منابع Cloudflare نیست.

## 1. هدف و مرز امنیتی

AST Guard یک کنترل CI برای جلوگیری از ایجاد مسیرهای جدید و بررسی‌نشده به توابع حساس Lifecycle و نوشتن مستقیم در جداول هویت/کلید Data Plane است. Guard باید تغییرات Production را تحلیل کند و در صورت کشف مسیر غیرمجاز یا الگوی تحلیل‌ناپذیر، CI را ناموفق کند.

Guard مکمل مجوزدهی زمان اجراست؛ جایگزین آن نیست. حتی Guard سبز، به‌تنهایی اثبات نمی‌کند که caller احراز هویت شده، دارای permission/scope درست است یا عملیات در زمان اجرا امن است.

## 2. محدوده فایل‌ها

- ورودی اصلی: تمام فایل‌های اجرایی TypeScript و JavaScript زیر `src/` که در build/runtime قابل استفاده‌اند.
- فایل‌های declaration، خروجی build، پوشه‌های vendor و فایل‌های تولیدشده فقط با فهرست صریح و قابل بازبینی قابل حذف از تحلیل‌اند؛ حذف کلی مسیرها با wildcard مجاز نیست.
- پوشه `test/` خارج از محدوده Production Guard است. تست‌های موجود مجازند APIهای Lifecycle را مستقیماً فراخوانی کنند و D1 fixture بسازند/تغییر دهند؛ این مجوز فقط برای تست است و نباید به `src/` سرایت کند.
- فایل‌های Migration و SQL مستنداتی در این نسخه موضوع Guard نیستند؛ کنترل آن‌ها باید با سیاست مستقل Migration انجام شود.
- مسیر فایل‌ها باید نسبت به ریشه مخزن canonical شوند. مسیرهای symlink، مسیرهای خارج از ریشه یا فایل ناشناخته باید خطا بدهند، نه اینکه بی‌صدا نادیده گرفته شوند.

## 3. دارایی‌های محافظت‌شده

### 3.1 توابع Lifecycle

نام‌های حساس فعلی:

- `beginDataPlaneSourceEnrollment`
- `beginDataPlaneKeyRotation`
- `completeDataPlaneKeyChallenge`
- `revokeDataPlaneSource`

در نسخه اول، فقط فایل زیر مجاز به تعریف و اجرای مستقیم این عملیات است:

`src/services/data-plane-source-lifecycle.ts`

این allowlist بر اساس مسیر دقیق و case-sensitive است؛ تطبیق بر اساس نام فایل، suffix یا پوشه کافی نیست. انتقال تابع به فایل دیگر، re-export آن از یک facade جدید یا اضافه کردن entrypoint جدید باید Guard را fail کند تا بازبینی امنیتی انجام شود.

### 3.2 جداول محافظت‌شده

- `data_plane_source_instances`
- `data_plane_signing_keys`
- `data_plane_key_challenges`
- `data_plane_source_events`

در نسخه اول، هرگونه نوشتن Production روی این جداول فقط در فایل Lifecycle مجاز است. خواندن این داده‌ها برای مصرف‌کننده‌های مجاز، از جمله pinned-key validation، می‌تواند خارج از فایل Lifecycle باقی بماند؛ اما الگوهای query پویا یا غیرقابل طبقه‌بندی باید fail closed شوند.

## 4. قواعد import و symbol flow

Guard باید با TypeScript Compiler API و Program واقعی مبتنی بر تنظیمات مخزن کار کند؛ جست‌وجوی متنی ساده یا regex به‌تنهایی کافی نیست.

موارد زیر باید شناسایی شوند:

1. named import با نام اصلی یا alias؛
2. namespace import و دسترسی property؛
3. default import در صورت re-export شدن symbol حساس؛
4. export declaration و re-export با یا بدون alias؛
5. `export *` از ماژولی که symbol حساس صادر می‌کند؛
6. dynamic import با مسیر literal قابل resolve؛
7. require با مسیر literal، در صورت وجود در کد اجرایی؛
8. call مستقیم، alias محلی، property access و element access با کلید literal؛
9. پاس‌دادن reference تابع حساس به callback یا متغیر، حتی اگر در همان فایل فراخوانی نشود.

هر reference به symbol حساس خارج از allowlist، حتی اگر call مستقیم پیدا نشود، violation است. Guard نباید صرفاً نام identifier را جست‌وجو کند؛ باید symbol resolution و مسیر واقعی import را تا حدی که Compiler API ممکن می‌کند دنبال کند.

اگر dynamic import/require یا computed property به‌صورت ایستا قابل resolve نباشد و بتواند به ماژول یا symbol حساس برسد، Guard باید خطای تحلیل‌ناپذیر بدهد. الگوهای reflection و بارگذاری کد از ورودی runtime با یک AST Guard عمومی قابل اثبات نیستند؛ استفاده از آن‌ها در محدوده Lifecycle ممنوع و نیازمند بررسی جداگانه است.

## 5. قواعد نوشتن مستقیم SQL

Guard باید تمام SQL literalها و template literalهای موجود در `src/` را استخراج کند و context فراخوانی آن‌ها را بررسی کند؛ از جمله الگوهای رایج D1 مانند:

- `db.prepare(sql)`
- `statement.bind(...)`
- `statement.run()`
- `statement.all()`
- `statement.first()`
- `db.batch(...)`
- `db.exec(sql)`

این فهرست بسته و نهایی نیست؛ هر API جدید برای اجرای SQL باید در آزمون‌های Guard پوشش داده شود.

### 5.1 طبقه‌بندی

- دستورهای نوشتن مانند INSERT، UPDATE، DELETE، REPLACE و UPSERT روی جدول محافظت‌شده خارج از فایل Lifecycle ممنوع‌اند.
- DDL مانند CREATE، ALTER، DROP و TRUNCATE روی دارایی محافظت‌شده در کد runtime ممنوع است، حتی اگر در فایل Lifecycle باشد؛ تغییر Schema فقط از مسیر Migration بازبینی‌شده انجام می‌شود.
- SELECT صرفاً خواندنی خارج از Lifecycle می‌تواند مجاز باشد.
- CTE، subquery، چند statement در یک literal، commentهای SQL و quoted identifierها باید در tokenizer در نظر گرفته شوند تا طبقه‌بندی سطحی باعث false negative نشود.
- نام جدول باید پس از حذف quoting و نرمال‌سازی identifier با فهرست محافظت‌شده تطبیق داده شود؛ تطبیق substring کافی نیست.

### 5.2 SQL پویا و template literal

- template literal بدون interpolation که متن SQL ثابت دارد، قابل تحلیل است.
- اگر interpolation یا concatenation روی بخشی از SQL اثر بگذارد و Guard نتواند متن نهایی را با قطعیت طبقه‌بندی کند، نتیجه باید fail closed باشد.
- اگر نام جدول محافظت‌شده از متغیر، آرایه، helper، query builder یا داده runtime ساخته شود، Guard باید الگوی پویا را violation بداند؛ حتی اگر نام جدول در همان فایل literal نباشد، استفاده از API اجرای SQL با متن غیرقابل تحلیل نیازمند allowlist صریح و محدود است.
- هر allowlist برای helperهای SQL باید دقیقاً به symbol و فایل مشخص متصل باشد و همراه با تست منفی/مثبت باشد. Allowlist عمومی بر اساس نام تابع ممنوع است.

## 6. مرز مجاز Lifecycle module

وجود فایل در allowlist به معنی معافیت کامل آن از همه بررسی‌ها نیست.

- Guard باید مطمئن شود تعریف چهار عملیات حساس و نوشتن روی چهار جدول فقط در همان فایل انجام می‌شود.
- اضافه شدن فایل اجرایی جدید یا helper خارج از فایل که به این جدول‌ها می‌نویسد، مجاز نیست.
- عملیات داخل Lifecycle module همچنان باید در مرحله بعد، Authorization Context اجباری دریافت کند؛ Actor صرفاً audit metadata است و نباید نقش مجوزدهی داشته باشد.
- Guard باید در صورت تغییر مسیر/نام فایل allowlist، حذف یا جابه‌جایی ناخواسته فایل، یا وجود بیش از یک نویسنده مجاز fail کند.

## 7. خروجی و کدهای خطا

هر finding باید حداقل شامل این موارد باشد:

- شناسه قانون، مانند `LIFECYCLE_IMPORT_OUTSIDE_ALLOWLIST` یا `PROTECTED_TABLE_WRITE_OUTSIDE_ALLOWLIST`؛
- مسیر فایل و شماره خط/ستون؛
- نوع symbol یا جدول محافظت‌شده؛
- نوع الگو: import، re-export، call، SQL write، dynamic SQL یا تحلیل‌ناپذیر؛
- توضیح کوتاه و راهنمای رفع.

گزارش نباید مقادیر Secret، private key، credential، payload اتصال، UUID مشتری یا متن کامل داده حساس را چاپ کند. متن SQL فقط در صورت نیاز و پس از حذف literalهای حساس/مقادیر bind شده می‌تواند به شکل محدود نمایش داده شود.

خروجی باید deterministic باشد: ترتیب findingها بر اساس مسیر، خط، ستون و شناسه قانون ثابت باشد. اجرای Guard روی یک commit یکسان باید نتیجه یکسان تولید کند.

## 8. سیاست Fail-Closed

CI باید در موارد زیر fail شود:

- import/re-export/reference غیرمجاز به Lifecycle symbol؛
- نوشتن مستقیم روی جدول محافظت‌شده خارج از allowlist؛
- DDL runtime روی جدول محافظت‌شده؛
- SQL پویا یا AST pattern ناشناخته که ممکن است مسیر نوشتن را پنهان کند؛
- خطای parse، خطای TypeScript Program، فایل خارج از محدوده مورد انتظار یا مسیر resolve نشده؛
- استفاده از API اجرای SQL که Guard هنوز آن را نمی‌شناسد و نمی‌تواند امن طبقه‌بندی کند؛
- حذف یا تضعیف ناخواسته ruleها/fixtureهای خود Guard.

نباید برای رفع خطای CI، rule را به‌صورت کلی خاموش یا فایل/پوشه را بدون توجیه امنیتی از تحلیل خارج کرد.

## 9. آزمون‌های الزامی Guard

### 9.1 مثبت‌های مجاز

- import و فراخوانی توابع Lifecycle در تست‌های `test/` خارج از scope Production Guard بماند.
- SELECT خواندنی روی جدول محافظت‌شده در ماژول مصرف‌کننده مجاز باشد.
- عملیات نوشتن مجاز در فایل Lifecycle شناسایی و به‌عنوان writer مجاز طبقه‌بندی شود.
- alias و namespaceهای بی‌خطر که به symbol حساس اشاره نمی‌کنند، false positive نسازند.

### 9.2 منفی‌های الزامی

- named import مستقیم در فایل Production جدید؛
- import با alias؛
- namespace import و call از طریق property؛
- re-export مستقیم و `export *`؛
- dynamic import با مسیر literal به Lifecycle module؛
- reference دادن تابع حساس به متغیر/callback؛
- INSERT/UPDATE/DELETE/REPLACE روی هر یک از چهار جدول در فایل غیرمجاز؛
- نوشتن از طریق `prepare().bind().run()` و `batch()`؛
- DDL runtime روی جدول محافظت‌شده؛
- SQL template دارای interpolation مبهم؛
- نام جدول ساخته‌شده با concatenation یا helper غیرقابل تحلیل؛
- SQL چند statement و CTE که نوشتن محافظت‌شده را پنهان می‌کند؛
- خطای parse یا API اجرای SQL ناشناخته؛
- انتقال allowlist به فایل مشابه یا اضافه کردن writer دوم.

### 9.3 آزمون عدم تغییر

Guard صرفاً تحلیل‌گر است و نباید D1، فایل‌های مخزن، Cloudflare یا state خارجی را تغییر دهد. تست‌های خود Guard باید fixtureهای موقت و ایزوله بسازند و اثبات کنند هیچ عملیات runtime/DB در اجرای Guard انجام نمی‌شود.

## 10. اتصال به CI

- اجرای Guard باید در همان workflow الزامی PR و روی تغییرات Production اجرا شود.
- تغییرات `src/**`، خود Guard، تست‌های Guard، پیکربندی TypeScript و allowlist باید حتماً آن را trigger کنند.
- اگر path filter یا workflow تغییر کرد، باید بررسی شود که تغییرات مستندات معماری نیز طبق سیاست فعلی CI رفتار مورد انتظار داشته باشند.
- اجرای محلی و CI باید از یک entrypoint و یک نسخه TypeScript موجود در lockfile استفاده کنند.
- افزودن dependency جدید مجاز/لازم فرض نمی‌شود؛ TypeScript در ممیزی PR114 به‌عنوان dependency مستقیم موجود ثبت شده است.
- Guard نباید به شبکه، GitHub API، Cloudflare API یا Secret نیاز داشته باشد.

## 11. محدودیت‌های صریح

AST Guard نمی‌تواند به‌تنهایی این موارد را اثبات کند:

- احراز هویت واقعی service identity در runtime؛
- مجوز operation و scope برای هر caller؛
- صحت command ID، replay protection و fencing؛
- نبود مسیر از طریق reflection، eval، native addon یا کد تولیدشده خارج از scope؛
- صحت ترتیب عملیات D1 و Durable Object؛
- نبود race condition یا صحت reconciliation؛
- عدم دسترسی از طریق قابلیت‌های runtime خارج از کد تحلیل‌شده.

بنابراین Guard باید همراه با Lifecycle Authorization Context، تست‌های permission/scope/fencing، تست‌های منفی و zero-mutation، و بازبینی call graph اجرا شود.

## 12. معیار پذیرش طراحی

پیش از پیاده‌سازی باید موارد زیر بازبینی و تثبیت شوند:

1. فهرست دقیق فایل‌های اجرایی و تنظیمات TypeScript مورد استفاده؛
2. فهرست کامل APIهای SQL/DB و wrapperهای موجود در مخزن؛
3. نحوه resolve کردن aliasها و re-exportها در Compiler API؛
4. tokenizer/طبقه‌بندی SQL و سیاست template literal؛
5. fixtureهای مثبت/منفی و انتظار هر سناریو؛
6. فرمت گزارش، کدهای خطا و عدم افشای داده حساس؛
7. اتصال به required CI و تضمین fail-closed بودن؛
8. بازبینی امنیتی allowlist و سیاست تغییر آن.

## 13. گیت اجرای بعدی

این سند فقط طراحی است. پس از بازبینی و تثبیت قرارداد، مرحله بعد می‌تواند پیشنهاد پیاده‌سازی AST Guard و تست‌های اختصاصی در PR جداگانه باشد. اجرای آن نیازمند تغییر کد/تست/Workflow است و باید پیش از شروع به‌عنوان گیت اجرایی مستقل بررسی شود.

هیچ PR در این مرحله نباید merge شود و هیچ Production/Cloudflare resource نباید تغییر کند.
