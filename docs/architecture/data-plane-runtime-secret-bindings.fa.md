# مدیریت Secretهای تنظیمات Data Plane در Worker

این سرویس دو primitive محدود برای Secret bindingهای متعلق به VIRAN فراهم می‌کند:

- افزودن یک binding از نوع `secret_text` با نامی که با `VIRAN_DP_` شروع می‌شود.
- حذف یک binding با همین پیشوند برای جبران‌سازی کنترل‌شده.

## قرارداد امنیتی

- فقط نام‌های `VIRAN_DP_*` پذیرفته می‌شوند؛ این محدودیت از تغییر Secretهای نامرتبط Worker جلوگیری می‌کند.
- مقدار Secret در نتیجه تابع، log یا پیام خطای بازگشتی قرار نمی‌گیرد.
- مقدار فقط در بدنه درخواست HTTPS به Cloudflare ارسال می‌شود.
- هر فراخوانی دقیقاً یک درخواست می‌فرستد؛ retry یا overwrite خودکار وجود ندارد.
- پاسخ شبکه‌ای نامشخص، HTTP 5xx یا پاسخ موفق با envelope نامعتبر به‌صورت `secret_binding_outcome_unknown` گزارش می‌شود.
- در وضعیت نامشخص، caller نباید همان درخواست را کورکورانه تکرار کند؛ ابتدا باید وضعیت binding در Cloudflare بررسی شود.
- عملیات افزودن چند binding تراکنش اتمیک نیست؛ caller باید پیشرفت هر binding را جداگانه ثبت و شکست‌های میانی را مدیریت کند.

## کاربرد در ثبت Source

این primitive می‌تواند مقادیر اعتماد Provisioner را به‌صورت Secret Text در Worker مقصد قرار دهد؛ از جمله شناسه Provisioner، شناسه کلید اعتمادشده، کلید عمومی Provisioner، شناسه Worker مقصد و مشخصات Source/کلید امضای Worker.

این مرحله به‌تنهایی Provisioner را فعال نمی‌کند. فعال‌سازی Source همچنان فقط پس از امضای Challenge توسط Worker مقصد و تأیید امضا در D1 مجاز است.

## مرزهای این تغییر

- هیچ Route یا Telegram command به این API متصل نشده است.
- هیچ Worker، Secret، D1، Durable Object یا منبع واقعی Cloudflare تغییر داده نشده است.
- این تغییر binding نوع Durable Object مانند `PROVISIONER_REPLAY` را ایجاد نمی‌کند؛ آن binding باید در پیکربندی نسخه Worker به‌صورت جداگانه تعریف شود.
- این تغییر کلید خصوصی Worker را تولید یا ثبت نمی‌کند؛ آن کار در helper مستقل `cloudflare-worker-data-plane-signing-key-api` انجام می‌شود.
- حذف Secret یک عملیات جبرانی است و موفقیت آن باید از پاسخ Cloudflare تأیید شود؛ پاسخ نامشخص به معنی حذف‌شدن قطعی نیست.
