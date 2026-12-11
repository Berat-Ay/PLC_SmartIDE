# ASUS Tinker Board (RK3288) — Armbian & M0 Jitter Kapısı Kurulum Rehberi

Bu rehber, **M0 (Donanım & RT Mimari Kapısı)** aşamasını sıfırdan kurup gerçek RK3288 donanımında 10 ms `SCHED_FIFO` jitter ölçümünü almak için hazırlanmıştır.

---

## 1. Headless Armbian Kurulumu (microSD)

1. Resmi **Armbian Bookworm Minimal / CLI** imajını **ASUS Tinker Board (RK3288)** için indirin.
2. **balenaEtcher** veya **Raspberry Pi Imager** ile microSD karta yazdırın.
3. Tinker Board'a **Ethernet kablosu** ve **kaliteli 5V / 3A güç adaptörü** bağlayın (zayıf micro-USB kabloları RK3288'de brownout reset yapar; pasif soğutucu takılı olmalıdır).
4. Router üzerinden kartın IP adresini bulun (veya UART/HDMI ile görün) ve SSH ile bağlanın (`ssh root@<TINKER_IP>`, ilk açılış sihirbazında şifre ve kullanıcı oluşturun).

---

## 2. Statik IP ve mDNS (`rungline-plc.local`)

```bash
sudo apt update
sudo apt install -y avahi-daemon rt-tests
sudo hostnamectl set-hostname rungline-plc
sudo systemctl enable --now avahi-daemon
```

*(Not: Armbian Bookworm'da `cpufrequtils` mevcuttur; Debian **Trixie**'de kaldırıldığı için aşağıdaki `systemd` birimi kullanılır.)*

Opsiyonel statik IP (NetworkManager / `nmtui` ile Ethernet arayüzüne ör. `192.168.1.50/24` atayın). Bundan sonra PC'den `rungline-plc.local` veya statik IP ile erişebilirsiniz.

---

## 3. RK3288 Zorunlu Kararlılık Ayarları

### A. CPU Governor'ı `performance` Moduna Kilitleme (DVFS Jitter Önlemi)
```bash
cat <<'EOF' | sudo tee /etc/systemd/system/cpu-performance.service
[Unit]
Description=Set CPU scaling governor to performance
After=multi-user.target

[Service]
Type=oneshot
ExecStart=/bin/sh -c 'for f in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do [ -w "$f" ] && echo performance > "$f"; done'

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now cpu-performance.service
cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor
# Çıktı: performance
```

### B. SD Kart Aşınmasını Önlemek İçin `journald` RAM Modu
```bash
sudo mkdir -p /etc/systemd/journald.conf.d
cat <<'EOF' | sudo tee /etc/systemd/journald.conf.d/volatile.conf
[Journal]
Storage=volatile
RuntimeMaxUse=32M
EOF
sudo systemctl restart systemd-journald
```

### C. Termal Durum Kontrolü
```bash
cat /sys/class/thermal/thermal_zone0/temp
# Örn. 45000 = 45°C (80°C üstü termal throttle jitter yapar)
```

---

## 4. WSL'de ARMv7 Cross-Compile (PC)

WSL (`Ubuntu-22.04`) içinde tek seferlik araç zinciri kurulumu:

```bash
sudo apt update && sudo apt install -y build-essential gcc-arm-linux-gnueabihf curl
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"
rustup target add armv7-unknown-linux-gnueabihf
```

Ardından proje kökünden cross-compile betiğini çalıştırın:

```bash
chmod +x runtime-rs/deploy/build-armhf.sh
./runtime-rs/deploy/build-armhf.sh
```

Üretilen binary'yi ve benchmark betiğini Tinker Board'a kopyalayın:

```bash
scp runtime-rs/target/armv7-unknown-linux-gnueabihf/release/m0_jitter_bench \
    runtime-rs/deploy/m0-run-bench.sh \
    <USER>@rungline-plc.local:~/
```

---

## 5. M0 Jitter Benchmark Çalıştırma

1. **Tinker Board SSH oturumunda:**
   ```bash
   chmod +x ~/m0_jitter_bench ~/m0-run-bench.sh
   sudo ~/m0-run-bench.sh ~/m0_jitter_bench
   ```
   *(Önce 60 sn `cyclictest`, ardından port `502` dinleyen 60 sn `m0_jitter_bench` başlar.)*

2. **PC tarafında (PowerShell veya WSL — `m0_jitter_bench` başladıktan hemen sonra):**
   ```powershell
   node runtime-rs/deploy/m0-modbus-load.mjs --host rungline-plc.local --port 502 --interval-ms 20 --duration-sec 65
   ```

3. **Sonucu Paylaşma:**
   Tinker Board ekranındaki `cyclictest` özetini ve `~/m0_result.json` çıktısını paylaşın:
   - Hedef kapı: `p99_jitter_us < 1000`, `max_jitter_us < 3000`, `missed_cycles == 0`.
   - Bu değerler sağlanırsa standart Armbian çekirdeği ile **M1**'e geçilir; sağlanmazsa `PREEMPT_RT` çekirdek seçeneği değerlendirilir.

---

## 6. M7 — Fiziksel 3.3V HIL Kablolama Kuralları ve Şemalar

> [!CAUTION]
> **1. YALNIZCA 3.3V MANTIK SEVİYESİ:** ASUS Tinker Board (RK3288) 40-pin GPIO başlığı **5V toleranslı değildir**. Hiçbir giriş pinine doğrudan 5V veya endüstriyel 24V uygulamayın; röle kartlarında izole **`JD-VCC`** kullanın.

### A. Çift Kanallı NC E-Stop Bağlantısı (Donanım + Yazılım)

```
+5V Harici Besleme ---> [ NC E-Stop Kanal 1 ] ---> Röle Kartı JD-VCC (Donanımla anında güç kesme)
                                                    (Yazılım kilitlense bile röle mekanik olarak açılır)

+3.3V (Pin 1/17) ---> [ NC E-Stop Kanal 2 ] --+---> GPIO Girişi (örn. gpiochip5 line 12)
                                              |
                                           [10 kΩ]  <-- Harici pull-down (kablo kopunca LOW -> ESTOP)
                                              |
                                             GND
```

- **Fail-Safe Mantık:** `gpio.toml` içinde `nc_active_low = true` ayarlıdır. E-Stop basıldığında veya sinyal kablosu koptuğunda hat `LOW` olur ve hem `gpiocdev` kenar kesme thread'i (öncelik 85) hem scan döngüsü anında `ESTOP` kilidine geçer.

### B. Active-LOW Opto-İzole Röle Modülü (`%Q7.0`)

```
+3.3V --- [10 kΩ Pull-Up] ---+---> Röle IN1 (%Q7.0 - active_low = true)
                             |
GPIO Çıkışı -----------------+

Röle VCC <--- +3.3V (opto LED anot referansı)
Röle GND <--- GND
Röle JD-VCC <--- +5V Harici (NC E-Stop Kanal 1 üzerinden!)
```

- **Neden 10 kΩ Pull-Up Zorunlu:** `SIGKILL` (`kill -9`) veya kernel panic anında Linux GPIO hattı high-Z (input) olabilir. Harici 10 kΩ pull-up direnci `IN1`'i +3.3V'ta tutarak active-LOW rölenin kendiliğinden çekmesini önler.

### C. `RUN` / `FAULT` / `PLANT LINK` Durum LED'leri (Active-HIGH)

```
GPIO Çıkışı (RUN / FAULT / LINK) --+--> [330 Ω - 1 kΩ] ---> [LED+] --|>|-- [LED-] ---> GND
                                   |
                                [10 kΩ] <-- Harici pull-down (High-Z durumunda LED sönük kalır)
                                   |
                                  GND
```

---

## 7. Tinker Board `gpioinfo` Pin Doğrulama ve `gpio.toml`

Armbian/Trixie çekirdek sürümlerine göre `gpiochipN` numaraları değişebilir. Bağlantıdan önce kartta çalıştırın:

```bash
sudo apt install -y gpiod python3
sudo gpioinfo
```

`gpioinfo` çıktısından boşta olan 40-pin başlık pinlerinin `chip` ve `line` numaralarını alıp `runtime-rs/deploy/gpio.toml.example` dosyasını `/etc/rungline-plc/gpio.toml` olarak düzenleyin.

---

## 8. `systemd` Servisi ve GPIO İzinleri Kurulumu

```bash
# 1. Servis kullanıcısı ve /dev/gpiochip* udev kuralı
sudo groupadd -f gpio
sudo useradd --system --no-create-home --shell /usr/sbin/nologin -G gpio rungline || sudo usermod -aG gpio rungline

cat <<'EOF' | sudo tee /etc/udev/rules.d/99-rungline-gpio.rules
SUBSYSTEM=="gpio", GROUP="gpio", MODE="0660"
KERNEL=="gpiochip*", GROUP="gpio", MODE="0660"
EOF
sudo udevadm control --reload-rules && sudo udevadm trigger

# 2. Yapılandırma, API anahtarı ve binary kurulumu
sudo mkdir -p /etc/rungline-plc /var/lib/rungline-plc
sudo chown rungline:rungline /var/lib/rungline-plc
sudo cp ~/rungline-plc /usr/local/bin/rungline-plc
sudo cp ~/rungline-safe-gpio.sh /usr/local/bin/rungline-safe-gpio.sh
sudo chmod +x /usr/local/bin/rungline-plc /usr/local/bin/rungline-safe-gpio.sh
sudo cp ~/config.toml.example /etc/rungline-plc/config.toml
sudo cp ~/gpio.toml.example /etc/rungline-plc/gpio.toml

# 64 karakterlik rastgele X-API-Key üret
openssl rand -hex 32 | sudo tee /etc/rungline-plc/api.key > /dev/null
sudo chmod 0600 /etc/rungline-plc/api.key

# 3. systemd servisini etkinleştir
sudo cp ~/rungline-plc.service /etc/systemd/system/rungline-plc.service
sudo systemctl daemon-reload
sudo systemctl enable --now rungline-plc.service
sudo systemctl status rungline-plc.service
```

---

## 9. M7 Fiziksel Güvenlik Kabul Test Listesi

1. **Normal Röle & LED Kontrolü:** IDE'den `examples/hil_sorting_filling_demo` projesini deploy edip `RUN` yapın; `RUN` LED yanmalı, 2D simülatörden `Start` verince `%Q7.0` rölesi çekmeli, `Plant` bağlantısı kesilince `PLANT LINK` LED sönmelidir.
2. **Çift Kanallı E-Stop Basma & Kablo Çekme (`≤ 20 ms`):** `RUN` halindeyken E-Stop butonuna basın (ardından testi bırakıp Kanal 2 kablosunu çekin):
   - Kanal 1 röle `JD-VCC`'yi anında keser; IDE Telemetri panelinde `ESTOP` ve kartta `FAULT` LED görünür.
   - E-Stop basılıyken `RUN` denemesi `409 Conflict` ile reddedilir; fiziksel buton bırakılıp `ACK FAULT` çağrılmadan röle tekrar enerjilenmez.
3. **`SIGKILL` + `ExecStopPost=` Fail-Safe Testi:**
   ```bash
   sudo kill -9 "$(pidof rungline-plc)"
   ```
   Harici pull-up/pull-down dirençleri ve `ExecStopPost=/usr/local/bin/rungline-safe-gpio.sh` sayesinde röle çekmez ve çıkışlar `safe_state` seviyesinde kalır.
