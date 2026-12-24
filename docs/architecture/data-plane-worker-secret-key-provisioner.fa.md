# قرارداد Provisioner کلید امضای Data Plane

وضعیت: پیاده‌سازی آداپتور API و تست شبیه‌سازی‌شده؛ هنوز به مسیر اجرایی یا Cloudflare واقعی متصل نیست.

## تصمیم فنی

برای کلید Ed25519 از binding نوع `secret_key` استفاده می‌کنیم، نه `secret_text`. قرارداد فعلی Cloudflare Workers API برای افزودن Secret به اسکریپت:

- `PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets`
- بدنه از نوع `secret_key` با `format: pkcs8`
- الگوریتم `{ name: "Ed25519" }`
- مجوز استفاده فقط `["sign"]`
- فیلد `key_base64` در قرارداد API به‌عنوان write-only و sensitive مشخص شده است.
- مجوز API لازم برای این عملیات `Workers Scripts Write` است؛ توکن باید فقط به Account مقصد محدود شود.

این انتخاب، کلید خصوصی را به‌صورت متن عادی در binding ذخیره نمی‌کند و سطح دسترسی آن را به امضا محدود می‌کند. با این حال، پذیرش درخواست API به‌تنهایی اثبات نمی‌کند که Worker مقصد کلید درست را در runtime بارگذاری کرده است؛ امضای Challenge از خود Worker همچنان شرط فعال‌سازی است.

## نام binding

نام binding از SHA-256 شناسه غیرقابل‌تغییر Key ساخته می‌شود:

`VIRAN_DP_SK_<32 HEX CHARACTERS>`

این نام:
- برای retry همان Key ثابت است.
- برای Key جدید متفاوت است.
- خود `keyId` یا شناسه Source را در نام binding آشکار نمی‌کند.
- برای Rotation، binding جدید می‌سازد و binding قدیمی را دست‌نخورده نگه می‌دارد.

## ترتیب Enrollment

1. Provisioner در حافظه موقت خود یک جفت کلید Ed25519 تولید می‌کند.
2. کلید عمومی ۳۲ بایتی، شناسه‌های پایدار و nonce تصادفی ۳۲ بایتی به سرویس D1 lifecycle داده می‌شوند؛ D1 فقط کلید عمومی و hash nonce را نگه می‌دارد.
3. Provisioner تطابق کلید خصوصی PKCS#8 و کلید عمومی را با یک امضای آزمایشی محلی بررسی می‌کند.
4. Provisioner دقیقاً یک درخواست PUT برای binding اختصاصی همان Key می‌فرستد.
5. Worker مقصد Challenge ثبت‌شده را با binding کلید خود امضا می‌کند.
6. Control Plane امضا را با کلید عمومی D1 اعتبارسنجی می‌کند و فقط پس از موفقیت، Source و Key را فعال می‌کند.

## رفتار در خطا و retry

- خطای قطعی HTTP مانند 401، 403، 404، 409 یا 422 به کد امن و بدون متن Provider تبدیل می‌شود.
- 429 به‌عنوان rate limit برگردانده می‌شود؛ retry فقط پس از سیاست زمان‌بندی جداگانه و با همان عملیات مجاز است.
- قطع شبکه، پاسخ 5xx یا پاسخ موفقِ غیرقابل‌اعتبارسنجی، `secret_binding_outcome_unknown` است.
- این آداپتور در هیچ شرایطی PUT را خودکار تکرار نمی‌کند.
- GET metadata یا وجود نام binding نمی‌تواند محتوای کلید را اثبات کند؛ فقط امضای Challenge توسط Worker مقصد اثبات مالکیت کلید خصوصی متناظر را فراهم می‌کند.
- اگر نتیجه مبهم باشد، Source فعال نمی‌شود. ابتدا باید Challenge از Worker خوانده و بررسی شود؛ اگر اثبات ممکن نبود، Source باید quarantine/revoke شود. آپلود دوباره با نام قبلی ممنوع است.

## Rotation و نگهداری

- هر نسخه کلید binding مستقل دارد.
- کلید قبلی تا پایان پنجره verify تمام Leaseهای pin‌شده باید در Worker باقی بماند.
- `verify_until` باید از cutoff واقعی Leaseها به دست آید؛ مقدار دلخواه یا TTL ثابت قابل قبول نیست.
- حذف binding قدیمی تا زمان اثبات نهایی‌سازی Leaseها ممنوع است.
- این PR عملیات حذف، Rotation orchestration، Lease pinning یا Final Watermark را پیاده‌سازی نمی‌کند.

## مرز امنیتی و محدودیت فعلی

- PKCS#8 فقط به‌صورت transient در حافظه Provisioner و بدنه HTTPS درخواست API وجود دارد. صفرکردن کپی بایت‌ها best-effort است؛ رشته JSON و حافظه runtime تضمین پاک‌سازی قطعی ندارند.
- کلید خصوصی در D1، Durable Object، KV، R2، Outbox، GitHub، CI artifact یا log ذخیره نمی‌شود.
- آداپتور پاسخ Provider را به metadata محدود می‌کند و هیچ متن خطا یا بدنه خامی را برنمی‌گرداند.
- Provisioner باید یک مرز اجرایی محدود با دسترسی فقط به عملیات لازم داشته باشد؛ قرار دادن آن در مسیر عمومی یا Telegram ممنوع است.
- این PR فقط آداپتور قابل‌آزمایش و قرارداد معماری را اضافه می‌کند؛ هنوز route، binding واقعی، Worker challenge endpoint، Scheduler یا Cloudflare API call واقعی وجود ندارد.
- تست‌ها فقط از fetch شبیه‌سازی‌شده و جفت‌کلید موقت Web Crypto استفاده می‌کنند. آن‌ها persistence واقعی Secret یا اجرای binding در Cloudflare را اثبات نمی‌کنند.
- هیچ Worker، Secret، Account، D1، API token، binding یا deployment واقعی ایجاد یا تغییر نشده است.

## هزینه و استقرار

این تغییر محصول پولی جدیدی مانند Secrets Store یا سرویس خارجی اضافه نمی‌کند؛ از API مدیریت Worker و قابلیت Secret Key همان پلتفرم استفاده می‌کند. با این حال، محدودیت‌های پلن و سهمیه‌های حساب Cloudflare باید پیش از بهره‌برداری واقعی جداگانه بررسی شوند. هیچ هزینه یا ظرفیت نامحدودی فرض نشده است.

## منابع API مورد استفاده

- Cloudflare Workers Scripts API: عملیات Add a secret to a Worker script
- درخواست `secret_key` با قالب PKCS#8 و الگوریتم Web Crypto Ed25519
- سطح دسترسی `Workers Scripts Write`

