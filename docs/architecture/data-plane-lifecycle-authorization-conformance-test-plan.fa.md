# برنامه آزمون انطباق مجوزدهی چرخه‌عمر Data Plane و نگهبان CI

**وضعیت:** پیشنهاد آزمون و کنترل کیفیت؛ فقط مستندات، Draft برای بازبینی.  
**مبنا:** قرارداد Lifecycle Command Authorization، Provider RPC v1، D1–D10 و G1–G7.  
**محدودیت:** این سند مجوز پیاده‌سازی Runtime، تست اجرایی، تغییر CI workflow، DDL/Migration، Binding، Secret، Route، Scheduler، Cloudflare resource، Deployment، Production activation یا Merge نیست.

## ۱. هدف و مرز آزمون

این برنامه باید پیش از پیاده‌سازی، رفتار امنیتی مورد انتظار برای Enrollment، Rotation، Challenge completion، Revoke و عملیات آتی Suspend/Resume/Quarantine را دقیق کند.

آزمون‌ها باید سه موضوع را مستقل اثبات کنند:

1. **Authentication:** caller واقعاً همان Principal ادعاشده است.
2. **Authorization:** Principal برای operation، target، scope و audience مشخص مجوز دارد.
3. **Effect safety:** شکست یا ابهام در دو مرحله قبل، هیچ mutation ناخواسته یا آزادسازی منبع مرکزی ایجاد نمی‌کند.

موفقیت تست‌های فعلی Lifecycle یا اثبات possession کلید، جایگزین این سه دسته آزمون نیست.

## ۲. قرارداد عمومی هر آزمون منفی

برای هر درخواست ردشده باید این موارد بررسی شوند:

- پاسخ رد مشخص و پایدار، بدون افشای جزئیات حساس؛
- هیچ D1 mutation در چهار جدول Lifecycle؛
- هیچ افزایش security epoch یا lifecycle generation؛
- هیچ تغییر وضعیت Source/Key/Challenge؛
- هیچ فرمان جانبی به Provider یا Control Plane صادر نشود؛
- هیچ Admission Gate، Coordinator slot، Grant، quota reservation یا Subscription تغییر نکند؛
- فقط audit حداقلی و بدون Secret ثبت شود، مشروط به آنکه ثبت audit خودش مجاز و در دسترس باشد؛
- در خطای زیرساختی یا outcome نامعلوم، نتیجه «uncertain» باقی بماند و با command identity اصلی readback شود.

برای سنجش «بدون mutation»، آزمون باید snapshot پیش/پس از D1 و mock/spies تمام مرزهای RPC/DO را مقایسه کند؛ صرفاً بررسی HTTP status کافی نیست.

## ۳. ماتریس آزمون Authentication و Authorization

| شناسه | سناریو | انتظار |
|---|---|---|
| AUTH-01 | Authorization Context وجود ندارد | رد؛ صفر mutation |
| AUTH-02 | Context از body یا Actor ورودی جعل شده | رد؛ صفر mutation |
| AUTH-03 | امضای سرویس نامعتبر یا ناقص | رد؛ صفر mutation |
| AUTH-04 | credential یا key لغوشده | رد؛ صفر mutation |
| AUTH-05 | credential منقضی یا خارج از clock-skew مجاز | رد؛ صفر mutation |
| AUTH-06 | audience اشتباه | رد؛ صفر mutation |
| AUTH-07 | principal ناشناخته یا غیرفعال | رد؛ صفر mutation |
| AUTH-08 | verifier یا Registry در دسترس نیست | fail closed؛ صفر mutation |
| AUTH-09 | Actor با هویت authenticated principal مغایر است | Actor نادیده/رد طبق قرارداد؛ هرگز منبع مجوز نیست |
| AUTH-10 | درخواست با نوع principal مجاز اما permission نامعتبر | رد؛ صفر mutation |
| AUTH-11 | source_key برای عملیات مدیریتی مانند Revoke استفاده شود | رد؛ possession معادل اختیار نیست |
| AUTH-12 | public_customer یا telegram_user مستقیماً Lifecycle را فراخوانی کند | رد در مرز داخلی؛ صفر mutation |

### ۳.۱ ماتریس Permission و Scope

برای هر operation در ماتریس سند قرارداد، موارد زیر به‌صورت جدول پارامتری آزموده شوند:

- permission دقیق مجاز؛
- permission مشابه اما ناکافی؛
- permission خالی؛
- scope دقیق target؛
- scope متعلق به Provider دیگر؛
- Worker یا Source خارج از allowlist؛
- target حذف‌شده، منتقل‌شده یا revoked؛
- operation مجاز روی target غیرمجاز؛
- target مجاز با operation غیرمجاز.

حداقل باید دسترسی بین دو Provider مستقل و دو Worker در یک Provider آزموده شود. موفقیت دسترسی به A نباید هیچ دسترسی ضمنی به B ایجاد کند.

## ۴. ماتریس Challenge و چرخه کلید

| شناسه | سناریو | انتظار |
|---|---|---|
| CH-01 | امضای Challenge با کلید خصوصی متناظر و Challenge دقیق | فقط همان intent تکمیل شود |
| CH-02 | امضای نامعتبر | رد؛ Challenge و Source تغییر نکنند |
| CH-03 | Challenge منقضی | رد؛ هیچ transition انجام نشود |
| CH-04 | nonce تکراری یا replay | رد یا بازگرداندن نتیجه idempotent همان command، طبق مرحله |
| CH-05 | purpose اشتباه (enrollment به‌جای rotation) | رد |
| CH-06 | Source ID یا Key ID نامنطبق | رد |
| CH-07 | کلید جدید معتبر اما workflow آغاز نشده | رد؛ possession به‌تنهایی workflow نمی‌سازد |
| CH-08 | کلید قدیمی پس از تکمیل Rotation | برای Challenge جدید پذیرفته نشود |
| CH-09 | کلید در فاصله begin و complete لغو شود | completion رد شود |
| CH-10 | دو Rotation هم‌زمان برای یک Source | فقط workflow مجاز طبق serialization پذیرفته شود |
| CH-11 | Challenge با پاسخ دیررس پس از تغییر epoch | پاسخ stale رد شود |
| CH-12 | Challenge برای Source/Provider دیگر | رد؛ cross-scope ممنوع |

آزمون باید اثبات کند که Challenge signature صرفاً possession کلید را ثابت می‌کند و permission مدیریتی ایجاد نمی‌کند.

## ۵. Command Journal، idempotency و fencing

| شناسه | سناریو | انتظار |
|---|---|---|
| CMD-01 | command ID جدید با payload معتبر | intent یکتا ثبت شود |
| CMD-02 | همان ID و همان hash/operation/target/fencing | همان وضعیت/نتیجه قبلی؛ بدون اثر تکراری |
| CMD-03 | همان ID با payload hash متفاوت | conflict؛ بدون mutation دوم |
| CMD-04 | همان ID با operation متفاوت | conflict |
| CMD-05 | همان ID با target متفاوت | conflict |
| CMD-06 | همان ID با security epoch یا generation متفاوت | conflict/رد stale |
| CMD-07 | command قدیمی‌تر از epoch جاری | رد؛ وضعیت جدید عقب نرود |
| CMD-08 | nonce حمل‌ونقل replay شده | رد در replay boundary |
| CMD-09 | nonce جدید برای retry همان command | فقط همان intent و همان fingerprint |
| CMD-10 | پاسخ پس از commit گم شود | uncertain تا readback همان ID |
| CMD-11 | timeout پیش از معلوم‌شدن commit | uncertain؛ command جدید ممنوع |
| CMD-12 | restart پس از claim و قبل از نتیجه | recovery با journal پایدار |
| CMD-13 | دو caller هم‌زمان با command ID یکسان | یک اثر منطقی؛ پاسخ‌ها همگرا |
| CMD-14 | دو فرمان متعارض هم‌زمان | fencing/CAS مانع اعمال فرمان stale شود |
| CMD-15 | replay پس از پایان پنجره nonce اما command هنوز unresolved است | command journal مانع اثر تکراری شود |
| CMD-16 | ثبت audit یا journal ضروری شکست بخورد | fail closed؛ بدون mutation دامنه |

آزمون‌های journal باید سه دفتر را جدا نگه دارند: Lifecycle Command Journal، Provider Command Journal و Control Plane Command Journal. وجود رکورد در یک دفتر به‌تنهایی اثبات commit در دفتر دیگر نیست.

## ۶. Fault Injection و Recovery

حداقل نقاط fault زیر باید در هر transition حساس بررسی شوند:

1. قبل از ثبت intent؛
2. پس از ثبت intent و قبل از dispatch؛
3. پس از dispatch و قبل از دریافت پاسخ؛
4. پس از اثر D1 و قبل از ثبت نتیجه journal؛
5. پس از ثبت نتیجه و قبل از ارسال پاسخ؛
6. هنگام readback؛
7. هنگام ثبت audit؛
8. هنگام رقابت با Revoke یا Rotation دیگر؛
9. هنگام restart/retry؛
10. هنگام دریافت پاسخ دیررس از generation قبلی.

معیار پذیرش: هیچ fault یا timeout به success فرضی، duplicate mutation، reopen خودکار، آزادسازی ظرفیت یا تغییر وضعیت غیرقابل‌اثبات تبدیل نشود. Recovery باید با command ID، payload hash، target و fencing اصلی انجام شود.

## ۷. آزمون عدم اثر بر منابع مرکزی

Lifecycle Source فقط مالک وضعیت Source/Key/Challenge خود است. تست‌های Revoke، Suspend، Quarantine و Key Rotation باید assert کنند که به‌تنهایی:

- Admission Gate را نمی‌بندند یا باز نمی‌کنند، مگر workflow مستقل و مجاز G1–G7 صریحاً آن را فراخوانی کند؛
- Grant را settle نمی‌کنند؛
- quota reservation را آزاد نمی‌کنند؛
- Worker Coordinator slot را آزاد نمی‌کنند؛
- Subscription یا Assignment را terminal نمی‌کنند؛
- failover یا assignment جدید ایجاد نمی‌کنند.

برای عملیات امنیتی، توقف admission یا قطع اتصال موجود فقط از مسیرهای مالک و با قرارداد مستقل، شواهد معتبر و audit انجام می‌شود. هیچ تستی نباید timeout، حذف Source یا revoke کلید را terminal evidence فرض کند.

## ۸. نگهبان CI برای جلوگیری از بازگشت آسیب‌پذیری

### ۸.۱ اصل طراحی

Guard باید تغییرات کد اجرایی را تحلیل کند، نه اینکه صرفاً عبارت‌های متنی را جست‌وجو کند. پیشنهاد اصلی AST-based lint/test با TypeScript compiler API یا ابزار AST سازگار با پیکربندی موجود پروژه است؛ انتخاب ابزار نهایی پس از بررسی dependency و runtime انجام می‌شود.

### ۸.۲ قواعد ممنوعیت

CI باید تغییر را رد کند اگر:

1. فایل اجرایی جدیدی عملیات حساس Lifecycle را import/call کند، مگر از adapter مجاز ثبت‌شده؛
2. فایل اجرایی دیگری مستقیماً به جداول Lifecycle write کند؛
3. route عمومی، Telegram handler یا customer handler به توابع Lifecycle یا adapter داخلی دسترسی پیدا کند؛
4. عملیات حساس بدون Authorization Context اجباری یا verifier runtime قابل دسترسی شود؛
5. Actor یا فیلدهای body به‌عنوان منبع permission استفاده شوند؛
6. عملیات جدید بدون permission، scope و target policy مشخص اضافه شود؛
7. تست منفی مربوط به آن operation حذف یا skip شود؛
8. allowlist امنیتی بدون تغییر مستند و بازبینی مستقل گسترش یابد.

### ۸.۳ Allowlist محدود

- تنها Lifecycle service/Repository مجاز، نویسنده مستقیم جداول چهارگانه Lifecycle باشد.
- تنها adapter احراز هویت‌شده مجاز، caller عملیات حساس باشد.
- تست‌ها می‌توانند برای fixture یا آزمون سطح پایین دسترسی مستقیم داشته باشند، اما مسیر test-only باید از build اجرایی جدا باشد و هیچ allowlist تستی به src production تعمیم نیابد.
- فایل‌ها و مسیرهای مجاز باید با path دقیق و دلیل ثبت شوند؛ wildcard وسیع ممنوع است.

### ۸.۴ محدودیت AST Guard

AST Guard به‌تنهایی موارد زیر را کامل حل نمی‌کند: SQL پویا، aliasهای پیچیده، reflection، dynamic import، کد تولیدشده، wrapperهای چندلایه یا دسترسی غیرمستقیم از helper عمومی. بنابراین باید با موارد زیر ترکیب شود:

- مرز ماژولی/معماری روشن؛
- تست runtime منفی و بررسی اثر D1؛
- جست‌وجوی ایستای مکمل برای SQL/table names و dynamic imports؛
- بازبینی تغییرات allowlist؛
- تست‌های integration و fault injection.

هر موردی که Guard نتواند با اطمینان تحلیل کند باید هشدار/شکست محافظه‌کارانه ایجاد کند، نه اینکه بی‌صدا مجاز تلقی شود.

## ۹. ساختار پیشنهادی مجموعه تست

| لایه | هدف | معیار |
|---|---|---|
| Unit: verifier | امضا، audience، expiry، key state | deterministic fixtures |
| Unit: policy | permission و scope | ماتریس مثبت/منفی کامل |
| Unit: command journal | fingerprint، idempotency، fencing | collision و concurrency |
| Service integration | اثر واقعی روی D1 mock/test DB | صفر mutation در ردها |
| Route integration | عدم دسترسی Telegram/public | مسیرهای مستقیم و غیرمستقیم رد |
| Fault injection | restart، timeout، lost response | uncertain و recovery صحیح |
| Architecture/CI guard | جلوگیری از caller/writer جدید | شکست روی fixtureهای نقض‌کننده |
| Regression | رفتار قبلی Lifecycle | بدون تضعیف آزمون‌های فعلی |

Fixtureهای مثبت و منفی باید مستقل و قابل تکرار باشند. زمان، nonce، کلیدها و command IDها در fixture ثابت و مصنوعی باشند؛ هیچ Secret یا credential واقعی وارد تست و log نشود.

## ۱۰. معیار خروج از مرحله طراحی

- هر operation حساس به مجموعه آزمون Authentication، Authorization، Scope و Effect-safety متصل باشد.
- تمام ردهای امنیتی با اثبات صفر mutation دامنه همراه باشند.
- command retry و uncertain outcome با همان command identity حل شوند.
- cross-Provider و cross-Worker access آزموده شود.
- هیچ Source Lifecycle operation منابع Grant/Quota/Coordinator/Gate را آزاد نکند.
- Guard برای caller و writer جدید، AST-aware و fail-closed طراحی شده باشد.
- allowlistها دقیق، کوچک و قابل ممیزی باشند.
- تمام محدودیت‌های تحلیل ایستا و نقاط نیازمند تست Runtime صریح باشند.

## ۱۱. گیت‌های پیش از اجرای تست یا تغییر CI

این سند صرفاً طرح آزمون است. پیش از نوشتن تست اجرایی یا تغییر workflow باید جداگانه بررسی و تصویب شوند:

1. قرارداد نهایی Authorization Context و adapter؛
2. مرجع authoritative برای permission، scope، epoch و fencing؛
3. مالکیت و schema نهایی هر Command Journal؛
4. ساختار واقعی تست‌ها، ابزار AST و dependencyهای موجود؛
5. سیاست CI برای test-only allowlist و رفتار در فایل‌های غیرقابل‌تحلیل؛
6. نحوه اثبات صفر mutation و مرزهای RPC/DO در test environment؛
7. هزینه و زمان اجرای مجموعه تست و ترتیب اجرای آن‌ها.

تا پیش از تصویب این گیت‌ها، هیچ تست اجرایی، dependency، workflow یا runtime تغییر نمی‌کند.

## ۱۲. نتیجه

این برنامه سطح انتظار امنیتی را از «تابع درست پاسخ داد» به «caller درست، مجوز درست، target درست، یک اثر پایدار و قابل بازیابی، و صفر اثر جانبی غیرمجاز» ارتقا می‌دهد.

قبولی این سند فقط تأیید طراحی آزمون است؛ به‌معنای اجرای تست‌ها، اثبات امنیت Runtime، تأیید Production یا مجوز تغییر زیرساخت نیست.
