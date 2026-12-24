# آماده‌سازی طرح Provisioning و ثبت آن در Journal

این مرحله Manifest اعتماد Worker را به یک طرح ثابت و قابل ثبت در D1 تبدیل می‌کند. هدف آن این است که پیش از هر تغییر Provider، فهرست کامل Bindingهای موردنیاز و fingerprint مقدارهای Secret Text به‌صورت پایدار ثبت شوند.

## رفتار

- دقیقاً هفت Secret Text مجاز Manifest اعتبارسنجی می‌شوند.
- شناسه Source و Worker داخل Manifest باید با شناسه‌های عملیات برابر باشند.
- برای هر Secret Text مقدار SHA-256 محاسبه می‌شود؛ متن مقدار وارد Journal یا خروجی تابع نمی‌شود.
- Binding کلید خصوصی فقط با metadata نوع `secret_key` ثبت می‌شود؛ کلید خصوصی یا digest آن در این مرحله دریافت نمی‌شود.
- Binding مربوط به `PROVISIONER_REPLAY` با نوع `durable_object` ثبت می‌شود.
- در مجموع ۹ مرحله پیش از شروع عملیات Provider در Journal ایجاد می‌شود.
- تکرار همان operation با همان ورودی idempotent است؛ تغییر هر مقدار مطلوب، تعارض idempotency ایجاد می‌کند.

## مرزهای امنیتی

- این تابع هیچ API Cloudflare را فراخوانی نمی‌کند.
- هیچ Secret، کلید خصوصی، Worker، Durable Object، Route، Cron Trigger یا binding واقعی ساخته یا تغییر داده نمی‌شود.
- Journal فقط نام، نوع Binding و digest مقادیر Secret Text را ذخیره می‌کند.
- این مرحله هیچ وضعیت Provider را تأیید نمی‌کند و هیچ مرحله‌ای را از `planned` خارج نمی‌کند.
- پس از نتیجه مبهم Provider، صرف وجود نام Binding برای اثبات تطابق مقدار کافی نیست. تا زمانی که راهکار قابل اتکای مشاهده/تطبیق مقدار مطلوب وجود نداشته باشد، مرحله باید fail-closed بماند.
- اجرای این تابع به معنی آماده بودن Worker یا فعال شدن Source نیست.

## مرحله بعد

پس از این مرحله باید قرارداد مشاهده و reconciliation Provider به‌طور مستقل حل شود. برای Secret Textهای write-only، اگر Cloudflare مقدار یا fingerprint قابل مقایسه ارائه نکند، نتیجه مبهم نباید به‌صورت خودکار «موجود و صحیح» تلقی شود. همچنین نصب Durable Object binding و Secret Key نیازمند مسیرهای جداگانه و قابل آزمون است.
