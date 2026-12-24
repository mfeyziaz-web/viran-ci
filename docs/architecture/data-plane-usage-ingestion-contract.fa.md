# قرارداد دریافت مصرف Data Plane در VIRAN

**وضعیت:** مسیر HTTP عمومی عمداً غیرفعال است؛ قرارداد امنیتی و محدودیت‌های پیاده‌سازی در حال تکمیل است. هیچ Data Plane واقعی یا Production فعال نیست.

## Endpoint
- مسیر: `POST /internal/data-plane/usage`
- نوع محتوا: `application/json`
- سقف بدنه: ۱۶ KiB
- احراز هویت: امضای HMAC-SHA256 بدنه خام با کلید مستقل `DATA_PLANE_REPORT_HMAC_SECRET` و هدر `X-Viran-Signature: sha256=<hex>`.
- کلید باید حداقل ۳۲ کاراکتر باشد. در log، پاسخ خطا یا audit قرار نمی‌گیرد.
- secret فوق فقط برای این گزارش‌دهی است و با Telegram bot token یا webhook secret مشترک نیست.

## گزارش
گزارش شامل شناسه Batch، idempotency key، source instance، measurement epoch، sequence، شناسه Subscription/Assignment/Worker/Lease، بایت Upload و Download و زمان مشاهده است. تمام شمارنده‌ها عدد صحیح امن و نامنفی هستند.

## Canonical hash و تکرار
Hash پایدار از JSON canonical با ترتیب ثابت فیلدها محاسبه می‌شود؛ امضا روی بدنه خام HTTP است.
- کلید تکرار و Batch ID با همان Hash: پاسخ duplicate، بدون اثر دوم.
- تعارض شناسه با Hash متفاوت یا برخورد دو رکورد: HTTP 409 و بدون اثر حسابداری.
- Stream identity شامل source instance و measurement epoch در Migration 0007 ذخیره می‌شود.
- Sequence در MVP برای هر Lease یکتا و صعودی است؛ محدودیت فعلی دیتابیس `UNIQUE(lease_id, sequence_number)` است، بنابراین تغییر source instance یا measurement epoch اجازه استفاده مجدد از Sequence را نمی‌دهد. برای شروع شمارنده از صفر باید Lease جدید صادر شود. این دو فیلد stream identity فعلاً برای ممیزی و ردیابی منشأ هستند.

## اعمال سهمیه
ورودی ابتدا با وضعیت `received` درج و سپس در همان D1 batch به `validated` منتقل می‌شود. Triggerهای موجود فقط در گذار معتبر، سهمیه Subscription و Lease را به‌روزرسانی می‌کنند. اگر هر دستور یا Trigger شکست بخورد، D1 batch باید همه تغییرات را rollback کند.
گزارش دیررس Lease تاریخی مطابق FKها و Triggerهای فعلی فقط در صورتی پذیرفته می‌شود که از سقف Grant و سهمیه Subscription عبور نکند؛ این گزارش سهمیه رزروشده جدید ایجاد نمی‌کند.

## محدودیت‌ها
- HMAC مشترک یک اعتبارنامه سراسری برای فرستنده‌های دارای دسترسی است؛ پیش از Production باید کلید جداگانه برای هر Worker/Account یا سازوکار چرخش و ابطال credential طراحی شود.
- replay توسط idempotency و batch uniqueness مهار می‌شود، اما زمان گزارش به‌تنهایی معیار freshness نیست.
- گزارش‌های بیش از سهمیه یا ناسازگار فعلاً رد می‌شوند؛ مسیر قرنطینه پایدار و reconciliation جداگانه مرحله بعد است.
- این endpoint موتور پراکسی نیست و به‌تنهایی ترافیک را تولید یا محدود نمی‌کند.
- تا زمان تست D1 و اعتبارسنجی HMAC با Worker واقعی، فروش حجمی و Provisioning واقعی غیرفعال می‌ماند.


## اتصال تغییرناپذیر Lease به کلید Ed25519

Migration 0028 جدول `data_plane_lease_signing_key_pins` را اضافه می‌کند:
- هر Lease از نوع `data_plane_stream` باید دقیقاً به یک `source_instance_id`، `key_id` و `key_version` متصل شود.
- Pin فقط هنگام صدور Lease فعال، با Source فعال و کلید فعال همان Worker/Account و با `pinned_at = issued_at` قابل ثبت است.
- Pin پس از ثبت قابل تغییر یا حذف نیست.
- گزارش Usage فقط با همان کلید Pin‌شده قابل اعتبارسنجی است. پس از Rotation، کلید قدیمی فقط در وضعیت `verify_only` و تا `verify_until` قابل استفاده است؛ کلید جدید جایگزین Pin یک Lease قدیمی نمی‌شود.
- Final Watermark نیز باید `signature_key_version` برابر نسخه کلید Pin‌شده همان Lease داشته باشد.
- Source باید هنگام پذیرش گزارش فعال باشد؛ کلید revoked یا Source غیرفعال باعث رد گزارش می‌شود.

این Migration فقط مرزهای D1 را enforce می‌کند؛ بررسی واقعی امضای Ed25519 روی بدنه خام، جداسازی دامنه امضا، احراز هویت درخواست، و اتصال verifier به Handler هنوز پیاده‌سازی نشده است. تا تکمیل و تست آن‌ها، Route عمومی باید 404 بماند.
