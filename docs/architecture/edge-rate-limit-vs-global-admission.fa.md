# مقایسه Edge Rate Limiting با پذیرش سراسری Data Plane

**وضعیت:** بررسی معماری و پیشنهاد لایه‌بندی؛ بدون تغییر Runtime یا منابع Cloudflare.
**مبنای بررسی:** مستندات رسمی Cloudflare در ۲۳ دسامبر ۲۰۲۶.

## ۱. یافته جدید

Cloudflare یک Workers Rate Limiting API دارد که از طریق binding در اختیار Worker قرار می‌گیرد و می‌توان آن را در هر نقطه از کد، از جمله پیش از خواندن Body و پیش از lookup در D1، فراخوانی کرد.

این قابلیت برای کاهش فشار اولیه روی endpoint مفید است؛ اما **محدودکننده سراسری و دقیق نیست**:

- شمارنده‌ها در هر Cloudflare location جداگانه اعمال می‌شوند.
- به‌روزرسانی شمارنده‌ها بین instanceهای در حال اجرا پس‌زمینه‌ای و eventual-consistent است.
- در burst ممکن است تعداد درخواست‌های پذیرفته‌شده از حد تنظیم‌شده عبور کند.
- اشتراک namespace بین چند Worker، شمارنده را در همان location مشترک می‌کند، اما آن را به یک سقف سخت تبدیل نمی‌کند.
- بازه‌های پشتیبانی‌شده در پیکربندی مستند فعلی ۱۰ یا ۶۰ ثانیه هستند.
- این API برای محدودیت تقریبی و سریع طراحی شده است؛ برای یک سقف سخت در همه locationها، مستندات Cloudflare استفاده از Durable Objects را پیشنهاد می‌کنند.

منبع رسمی:
https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/

## ۲. جایگاه در معماری VIRAN

دو مسئله نباید با یک سازوکار اشتباه گرفته شوند:

### A. کاهش فشار ورودی (Edge admission filter)
هدف: کم کردن تعداد درخواست‌هایی که به خواندن Body، parse و D1 می‌رسند.

ویژگی قابل قبول:
- تقریبی بودن قابل تحمل است.
- رد موقت برخی درخواست‌های معتبر در زمان burst می‌تواند رخ دهد.
- شمارنده جهانی دقیق لازم نیست.
- هیچ تغییری در حسابداری و وضعیت اشتراک ایجاد نمی‌کند.

Workers Rate Limiting API می‌تواند نامزد این لایه باشد، مشروط به اثبات سازگاری و هزینه در پلن رایگان.

### B. سقف سخت منابع حساس (Strict global admission)
هدف: اثبات اینکه تعداد عملیات پذیرفته‌شده از سقف سراسری تعیین‌شده فراتر نمی‌رود؛ برای مثال، جلوگیری از عبور تعداد نامحدود عملیات هم‌زمان به مسیر حساس.

ویژگی لازم:
- هماهنگی اتمیک و مشترک بین همه درخواست‌های مشمول همان سقف.
- وضعیت پایدار و بازیابی‌پذیر.
- صدور و آزادسازی permit با idempotency.
- رفتار fail-closed هنگام timeout، overload یا unavailable.
- هیچ اتکا به شمارنده محلی isolate یا شمارنده تقریبی Edge.

Workers Rate Limiting API به‌تنهایی این تضمین را ارائه نمی‌کند. اگر این تضمین واقعاً لازم باشد، یک هماهنگ‌کننده strict مانند DO باید جداگانه ارزیابی شود.

## ۳. لایه‌بندی پیشنهادی

ترتیب مفهومی آینده، پس از تصویب و آزمون:

1. بررسی path و method.
2. بررسی Content-Type، Content-Encoding و canonical signature header؛ بدون خواندن Body.
3. **Edge Rate Limiting تقریبی** با کلید کوتاه و محدود، برای کاهش burst پیش از Body.
4. در صورت نیاز اثبات‌شده، **Strict global permit** با سقف سخت و هویت ثابت؛ نه با کلید مشتق از ورودی خام caller.
5. خواندن Body با محدودیت فعلی ۱۶ KiB، ۱۰۲۴ chunk و deadline ده ثانیه.
6. parse و validation.
7. احراز هویت با کلید Ed25519 پین‌شده به Lease.
8. سهمیه Source فقط با Source identity حاصل از verifier موفق.
9. D1 ingestion.

نکات:
- Edge Rate Limiting جایگزین Strict permit نیست.
- Strict permit نیز جایگزین احراز هویت نیست.
- هیچ Source ID، Lease ID یا هویت ادعایی از Body پیش از verifier قابل اعتماد نیست.
- اگر Edge limiter در دسترس نباشد، سیاست fail-closed یا مسیر جایگزین باید صریحاً تصمیم‌گیری و تست شود؛ fallback خاموش به عبور آزاد ممنوع است.
- پاسخ 429 فقط وقتی مناسب است که رد واقعاً ناشی از rate limit باشد؛ خطای زیرساختی limiter نباید به‌عنوان تخلف فرستنده گزارش شود.

## ۴. انتخاب کلید و حریم خصوصی

Workers Rate Limiting API یک مقدار string به‌عنوان key می‌پذیرد. انتخاب key برای VIRAN باید این قواعد را رعایت کند:

- قبل از احراز هویت، Source ID و Lease ID داخل Body هرگز key یا bucket نسازند.
- سیگنال شبکه‌ای فقط در صورتی قابل استفاده است که از لایه Edge مورد اعتماد آمده باشد.
- IP یا prefix شبکه، حتی اگر برای محدودیت موقت استفاده شود، هویت حساب یا منبع نیست.
- raw IP نباید در D1، Quarantine، ledger یا log دائمی ذخیره شود.
- محدودیت باید cardinality کنترل‌شده داشته باشد و با ورودی دلخواه caller تعداد namespace یا bucket ایجاد نکند.
- NAT و شبکه‌های اشتراکی می‌توانند چند کاربر واقعی را در یک کلید قرار دهند؛ بنابراین مقدار اولیه باید با آزمون و پایش خطای مثبت تنظیم شود، نه حدس.

در مرحله طراحی، از ثبت یا نگهداری raw network identifier خودداری می‌شود. شیوه نهایی ساخت key هنوز انتخاب نشده است.

## ۵. هزینه، پلن رایگان و سازگاری

مستند Rate Limiting API نحوه پیکربندی binding، کلید، بازه و رفتار consistency را توضیح می‌دهد؛ اما صفحه API به‌تنهایی برای اثبات تمام جزئیات eligibility و هزینه در حساب VIRAN کافی نیست.

پیش از انتخاب اجرایی باید:
- امکان استفاده از binding در Workers Free با مستندات قیمت‌گذاری جاری یا یک آزمون مجاز و ایزوله تأیید شود.
- روشن شود فراخوانی limiter چه اثری بر بودجه درخواست و CPU Worker دارد.
- سازگاری Wrangler فعلی پروژه بررسی شود. نسخه اعلام‌شده در package برابر ^4.68.0 است؛ مستند API حداقل Wrangler 4.36.0 را ذکر می‌کند.
- در صورت نیاز به namespace، فقط namespace جدید و اختصاصی VIRAN و پس از مجوز جداگانه ایجاد شود.
- هیچ namespace یا binding موجود در حساب برای پروژه‌های دیگر بازاستفاده نشود.

منابع رسمی:
- https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/
- https://developers.cloudflare.com/workers/platform/pricing/
- https://developers.cloudflare.com/workers/platform/limits/

## ۶. ماتریس انتخاب

| نیاز | Workers Rate Limiting API | Durable Object strict limiter |
|---|---|---|
| رد burst تقریبی پیش از Body | مناسب | مناسب، اما با هزینه هماهنگی |
| شمارنده مشترک در یک location | بله، با consistency تقریبی | بله، در همان object |
| شمارنده سراسری بین locationها | خیر | قابل طراحی |
| تضمین سقف سخت هم‌زمانی | خیر | فقط با permit پایدار و آزمون |
| نیاز به Source احراز‌شده | برای سهمیه Source بله | برای سهمیه Source بله |
| احتمال عبور از threshold | بله | نباید در الگوریتم strict رخ دهد |
| وابستگی به سهمیه DO | خیر | بله |
| اثبات سازگاری Free | هنوز نیازمند تأیید | SQLite DO در Free قابل استفاده است؛ سهمیه‌ها محدودند |

## ۷. طرح آزمون پیش از هر اتصال

### Edge limiter
1. عبور و رد در پنجره‌های ۱۰ و ۶۰ ثانیه.
2. burst چند instance در یک location؛ ثبت میزان overshoot، بدون فرض صفر بودن آن.
3. تکرار آزمون در چند location؛ اثبات جدا بودن allowanceها.
4. اشتراک namespace بین دو Worker آزمایشی؛ بررسی همگرایی تقریبی.
5. تأخیر/خطای binding و رفتار انتخاب‌شده برای fail-closed.
6. عدم ایجاد کلید با Source ID خام.
7. بررسی عدم ذخیره raw IP و داده حساس.

### Strict permit
1. رقابت برای آخرین slot و اثبات عدم پذیرش بیش از ظرفیت.
2. retry acquire و finalize با idempotency.
3. timeout پس از commit و بازیابی نتیجه با همان ticket.
4. restart/eviction و بازیابی permitهای فعال.
5. expiry، finalize دیررس و آزادسازی تکراری.
6. overload و DO unavailable؛ بدون عبور آزاد.
7. اندازه‌گیری RPC، SQLite reads/writes، CPU و latency.

### آزمون ترکیبی
- اثبات اینکه Edge filter بار DO را کم می‌کند، نه اینکه صحت strict limiter را جایگزین کند.
- محاسبه سهمیه روزانه و رفتار در زمان exhaustion.
- عدم تغییر Usage، Lease، رزرو، Subscription، ledger و Quarantine در هر رد ورودی.
- نگه‌داشتن Handler خارج از src/index.ts تا تکمیل گیت‌ها.

## ۸. تصمیم پیشنهادی

**پیشنهاد:** دو لایه را از نظر مسئولیت جدا نگه داریم:

- Workers Rate Limiting API به‌عنوان نامزد فیلتر تقریبی Edge، برای کاهش burst قبل از Body و D1؛ پس از تأیید Free-plan eligibility و آزمون.
- DO فقط در صورتی که نیاز واقعی به سقف سخت سراسری اثبات شد، به‌عنوان strict permit coordinator؛ نه برای هر نوع محدودیت نرخ و نه به‌عنوان انتخاب پیش‌فرض.

در حال حاضر هیچ‌کدام فعال یا به Worker متصل نمی‌شوند. این سند فقط انتخاب معماری و معیار آزمون را روشن می‌کند.

## ۹. گیت ایمنی

- هیچ تغییری در src/index.ts یا handler انجام نمی‌شود.
- هیچ ratelimits binding یا namespace واقعی اضافه نمی‌شود.
- هیچ DO namespace یا migration ایجاد نمی‌شود.
- هیچ Route، Secret، scheduler یا Worker منتشر/فعال نمی‌شود.
- منابع پروژه‌های دیگر در حساب Cloudflare دست‌نخورده باقی می‌مانند.
- PR فقط Draft و unmerged خواهد بود.
