# Stage D1 — ترکیب Runtime احراز هویت VLESS

## هدف

این PR، Runtime Factory اعتبارسنجی‌شدهٔ PR29 را به primitive احراز هویت VLESS در PR27 متصل می‌کند؛ بدون ثبت Route یا فعال‌سازی Data Plane.

## پیاده‌سازی

- `createVlessAuthenticationRuntime(bindings)` ابتدا D1 و دو Keyring مستقل را از طریق Factory موجود اعتبارسنجی می‌کند.
- در صورت نبود یا نامعتبر بودن هر ورودی، `null` برمی‌گرداند؛ هیچ کلید پیش‌فرض یا fallback وجود ندارد.
- در صورت پیکربندی معتبر، یک تابع احراز هویت می‌سازد که بایت‌های درخواست و timestamp را به `authenticateVlessTcpRequest` می‌دهد.
- احراز هویت همچنان فقط identity حداقلی را برمی‌گرداند؛ configText، customerUserId و ciphertext وارد خروجی Data Plane نمی‌شوند.

## مرزهای ایمنی

این PR صرفاً composition قابل‌آزمون است. هیچ route در `src/index.ts` اضافه یا تغییر نمی‌کند؛ هیچ D1 write، DO call، Admission Saga، socket، Relay، quota mutation یا payload forwarding انجام نمی‌شود. هیچ Secret واقعی، binding تولیدی، migration، webhook، cron یا deployment ساخته یا تغییر داده نمی‌شود.

## تست‌ها

- نبود DB یا هر Keyring، Runtime را غیرفعال می‌کند.
- Keyring خراب، Runtime را غیرفعال می‌کند.
- ورودی ناقص VLESS بدون lookup در D1 همان وضعیت incomplete را حفظ می‌کند.
- timestamp نامعتبر پیش از lookup رد می‌شود.
- تست‌های موجود Auth همچنان عدم افشای configText و customerUserId را بررسی می‌کنند.

## ادامهٔ کار

پیش از ساخت مسیر داخلی باید قرارداد صدور Credential با الگوریتم رمزگذاری و HMAC Lookup تطبیق داده شود و تست یکپارچهٔ D1 با fixtureهای محلی معتبر اضافه شود. Route عمومی و Secret provisioning خارج از این PR هستند.
