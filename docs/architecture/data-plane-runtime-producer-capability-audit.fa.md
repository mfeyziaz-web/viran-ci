# ممیزی قابلیت تولیدکننده Runtime برای Data Plane و Usage Reports

تاریخ ممیزی: 2026-12-09  
شاخه بررسی‌شده: `develop`  
مخزن: `mfeyziaz-web/viran`

## نتیجه اجرایی

در وضعیت فعلی مخزن، VIRAN دارای Control Plane، قرارداد انتزاعی Data Plane، parser محدود VLESS، مدیریت سهمیه در Durable Object و endpoint دریافت گزارش مصرف است؛ اما **هیچ runtime اجرایی قابل مشاهده‌ای وجود ندارد که اتصال مشتری را terminate/proxy کند، ترافیک را عبور دهد، بایت‌های Upload/Download را از جریان واقعی شبکه اندازه بگیرد و گزارش مصرف را تولید و ارسال کند.**

بنابراین قابلیت Final Watermark در runtime فعلی قابل پیاده‌سازی یا اثبات نیست. ایجاد منطق آزادسازی خودکار رزرو بر پایه watermark، پیش از انتخاب و پیاده‌سازی producer واقعی، ناایمن خواهد بود.

این نتیجه محدود به شواهد موجود در شاخه و فایل‌های بررسی‌شده است؛ وجود سرویس خارجی خارج از مخزن را رد نمی‌کند، اما در این ممیزی هیچ پیکربندی یا پیاده‌سازی متصل‌کننده‌ای برای آن پیدا نشد.

## شواهد کد

### 1. ورودی اصلی Worker

فایل `src/index.ts` مسیرهای زیر را route می‌کند:

- `/telegram/webhook`
- `/internal/data-plane/usage`
- `/health`

در handler اصلی `fetch` هیچ مسیر WebSocket Upgrade، proxy، TCP/UDP forwarding یا session handler دیده نمی‌شود. handler زمان‌بندی‌شده نیز فقط dispatcher اعلان‌های failover را اجرا می‌کند.

### 2. قرارداد Provider، نه Provider اجرایی

فایل `src/providers/data-plane.ts` صراحتاً اعلام می‌کند که این فایل فقط boundary/contract تعریف می‌کند و اتصال شبکه یا سرویس زنده ایجاد نمی‌کند.

این فایل:
- نوع پروتکل‌ها و transportها را تعریف می‌کند؛
- ساختار capability و usage report را تعریف می‌کند؛
- interface مربوط به `provision`, `suspend`, `resume`, `revoke` را تعریف می‌کند؛
- parser/validator گزارش مصرف را ارائه می‌دهد.

اما interface متد عملیاتی برای دریافت شمارنده از جریان واقعی، ارسال batch، بستن stream یا تولید Final Watermark ندارد. در فایل‌های زیرمجموعه `src/` هیچ کلاس اجرایی DataPlaneProvider یا adapter متصل به یک proxy runtime مشاهده نشد. تست Provider نیز Registry خالی می‌سازد و نبود Provider پیکربندی‌شده را تأیید می‌کند.

### 3. VLESS فعلی فقط Parser است

فایل `src/providers/worker-native/vless.ts` فقط header اولین پیام VLESS روی WebSocket را parse می‌کند. توضیح ابتدای فایل تصریح می‌کند که این ماژول:
- socket باز نمی‌کند؛
- subscription را authenticate نمی‌کند؛
- credential provision نمی‌کند؛
- اتصال مقصد را برقرار نمی‌کند.

کد صرفاً درخواست TCP را parse می‌کند و UDP را رد می‌کند. در مخزن، runtime فراخواننده‌ای که WebSocket را Upgrade کند، payload را به مقصد dial کند، داده‌های دو جهت را relay کند و شمارنده قابل اتکا ثبت کند پیدا نشد.

### 4. Durable Object سهمیه، موتور عبور ترافیک نیست

`src/providers/worker-native/quota-ledger-do.ts` session، byte grant، settlement، وضعیت uncertain و outbox را مدیریت می‌کند. این کلاس state و accounting مربوط به grant را نگه می‌دارد، اما در مسیرهای بررسی‌شده هیچ اتصال شبکه یا proxy session ندارد.

مدل `quota-ledger-model.ts` هنگام settlement، Upload و Download گزارش‌شده را جمع می‌کند و رزرو grant را آزاد می‌کند. این منطق به صحت داده‌ای وابسته است که caller به آن تحویل می‌دهد؛ خودش منبع اندازه‌گیری ترافیک نیست.

### 5. Ingestion فقط دریافت‌کننده است

`src/services/data-plane-usage-ingestion.ts` گزارش دارای هویت، sequence و شمارنده‌های جهت‌دار را دریافت می‌کند، امضای HMAC را بررسی می‌کند، idempotency را اعمال می‌کند و آن را در D1 ثبت/validate می‌کند.

این endpoint:
- producer گزارش نیست؛
- شمارنده شبکه را اندازه نمی‌گیرد؛
- توالی کامل stream را تا watermark نهایی اثبات نمی‌کند؛
- به‌تنهایی تضمین نمی‌کند پس از پیام نهایی، batch دیگری تولید نخواهد شد.

وجود endpoint دریافت گزارش، اثبات وجود فرستنده واقعی گزارش نیست.

### 6. تست‌ها چه چیزی را اثبات می‌کنند؟

- `test/worker-native-vless.test.ts`: parsing header، تشخیص آدرس/پورت و رد برخی commandها را آزمایش می‌کند؛ اتصال واقعی و انتقال داده را آزمایش نمی‌کند.
- `test/data-plane-provider.test.ts`: validation و capability assertion را با یک شیء capability نمونه آزمایش می‌کند؛ آن شیء، Provider اجرایی نیست.
- `test/data-plane-usage-ingestion.test.ts`: parsing، امضای گزارش و مسیر ingestion را پوشش می‌دهد؛ producer شبکه‌ای، شمارش واقعی bytes یا Final Watermark را اثبات نمی‌کند.

## ماتریس قابلیت فعلی

| قابلیت | وضعیت مشاهده‌شده |
|---|---|
| قرارداد عمومی Data Plane | موجود |
| parser محدود VLESS TCP | موجود |
| VLESS WebSocket runtime / Upgrade | مشاهده نشد |
| اتصال خروجی به مقصد و relay دوطرفه | مشاهده نشد |
| اندازه‌گیری واقعی Upload/Download در runtime | مشاهده نشد |
| تولید و ارسال خودکار Usage Batch | مشاهده نشد |
| هویت پایدار producer در runtime | در قرارداد گزارش تعریف شده؛ producer مشاهده نشد |
| sequence پیوسته در producer | در مدل grant برای grantها وجود دارد؛ stream producer اثبات نشده |
| Final Watermark producer | مشاهده نشد |
| تضمین عدم تولید batch بعد از final | مشاهده نشد |
| endpoint دریافت و اعتبارسنجی HMAC | موجود |
| ذخیره‌سازی usage در D1 | موجود |
| آزادسازی رزرو بر مبنای reconciliation نهایی stream | پیاده‌سازی نشده |

## پیامد معماری

1. Final Watermark contract و ingestion boundary می‌توانند به‌عنوان قراردادهای هدف حفظ شوند، اما نباید ادعا شود که runtime فعلی قادر به تولید watermark معتبر است.
2. هیچ migration یا تغییر D1 برای watermark نباید پیش از تعیین semantics واقعی producer و scope sequence/epoch اجرا شود.
3. هیچ release خودکاری نباید صرفاً از روی expiry، بسته‌شدن session، timeout یا نبود گزارش انجام شود؛ وضعیت نامطمئن باید held بماند.
4. Provider capability نباید از روی یک object نمونه یا interface به‌عنوان قابلیت عملیاتی اعلام شود. قابلیت فقط پس از اتصال runtime واقعی و تست integration قابل تأیید است.
5. وجود سرویس Data Plane خارجی ممکن است، اما تا وقتی endpoint، قرارداد ارتباطی، هویت producer، کلید مستقل، retry/durability و رفتار نهایی‌سازی آن مشخص و مستند نشده، نمی‌توان آن را مبنای accounting قطعی قرار داد.

## گام بعدی پیشنهادی

پیش از کدنویسی watermark، باید تصمیم معماری Data Plane گرفته شود: آیا VIRAN قرار است runtime عبور ترافیک را خودش اجرا کند یا به یک Data Plane خارجی متصل شود؟

برای هر گزینه باید این موارد مستند و قابل آزمون باشند:
- پشتیبانی واقعی از پروتکل و transport انتخاب‌شده؛
- احراز هویت هر مشتری و اتصال آن به subscription/assignment/lease؛
- شمارش دقیق bytes در هر دو جهت در نقطه‌ای که داده واقعاً عبور می‌کند؛
- دوام شمارنده‌ها در restart/crash و روش بازیابی؛
- تولید batchهای idempotent با sequence scope مشخص؛
- بستن قطعی stream و تولید final sequence و cumulative counters؛
- جلوگیری از پذیرش batch پس از final؛
- کلید/credential مستقل و قابل چرخش برای هر source instance؛
- تست integration شامل crash، retry، duplicate، sequence gap و finalization race.

تا تعیین و اثبات این موارد، Final Watermark و آزادسازی رزرو خودکار باید در وضعیت **Not Implemented / Blocked by Producer Runtime** باقی بمانند.

## محدودیت تغییرات این ممیزی

این commit فقط مستندات معماری را اضافه می‌کند. هیچ کد اجرایی، migration، تست، تنظیمات Wrangler، منبع Cloudflare، secret، binding یا deployment تغییر داده نشده است. Deploy Guard باید فعال باقی بماند.
