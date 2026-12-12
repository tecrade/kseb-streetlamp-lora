# Ra-08H LoRaWAN & Point-to-Point (P2P) Configuration Guide

This guide covers two ways to set up the **Ai-Thinker Ra-08H** module on Fedora Linux:
1. **LoRaWAN OTAA Mode:** Flash the official EU868 AT firmware and provision keys for the ThinkNode Network Console.
2. **Custom P2P Mode (IN865):** Compile and flash custom C firmware from the SDK for direct node-to-node communication at 865 MHz.

---

## 🛠️ Prerequisites & Environment Setup

### 1. Identify Your Serial Port
Connect your Ra-08H board via USB and find its device interface:
```bash
ls /dev/ttyUSB* /dev/ttyACM*
```

### 2. Grant Serial Port Permissions
Add your Linux user to the `dialout` group (log out and back in afterward):
```bash
sudo usermod -aG dialout \$USER
```

### 3. Install Python & ARM Toolchain Dependencies
Install Python serial tools, GNU Make, and the ARM cross-compiler:
```bash
sudo dnf install python3 python3-pip python3-pyserial arm-none-eabi-gcc-cs arm-none-eabi-newlib make -y
```

### 4. Clone the Official SDK
Clone the Ai-Thinker repository and move into the root folder:
```bash
git clone --recursive https://github.com/Ai-Thinker-AIoT/Ai-Thinker-LoRaWAN-Ra-08.git
cd Ai-Thinker-LoRaWAN-Ra-08
```

---

## 📡 Option 1: LoRaWAN OTAA End Node (Official AT Firmware)

### 1. Download Firmware & Enter Bootloader Mode
1. Download `(1956)Ra-08H_EU868_V4.18_P1.4.0_20221025.bin` from the [Ai-Thinker Ra-08 Docs](https://wxkf.ai-thinker.com/en/Ra-08/) into the root `Ai-Thinker-LoRaWAN-Ra-08/` directory.
2. Set the jumper cap to the **`RXD0`** side.
3. **Hold `IO2` (Boot)** -> **press and release `RST`** -> **release `IO2`**.

### 2. Flash the AT Binary
From the root `Ai-Thinker-LoRaWAN-Ra-08/` folder, run:
```bash
python3 build/scripts/tremo_loader.py -p /dev/ttyUSB0 -b 921600 flash 0x08000000 "(1956)Ra-08H_EU868_V4.18_P1.4.0_20221025.bin"
```

### 3. Switch Jumper & Open Serial Monitor
1. Press **`RST`**, then move the jumper cap to the **`LPRXD`** side.
2. Open the **Arduino IDE Serial Monitor** at **9600 baud** with **Both NL & CR** line endings.

### 4. Provision ThinkNode OTAA Credentials

#### Base Initialization
```at
AT+CGMR?
AT+CFREQBANDMASK=0001
AT+CULDLMODE=2
AT+CSAVE
AT+IREBOOT=0
```
*Press the physical **`RST`** button after reboot.*

#### Set Device Keys
```at
AT+CDEVEUI=YOUR_16_DIGIT_DEV_EUI_HERE
AT+CAPPEUI=YOUR_16_DIGIT_APP_EUI_HERE
AT+CAPPKEY=YOUR_32_DIGIT_APP_KEY_HERE
AT+CFREQBANDMASK=0001
AT+CULDLMODE=2
AT+CSAVE
AT+IREBOOT=0
```
*Press the physical **`RST`** button after reboot.*

#### Join & Test Uplink
```at
AT+CTXP=7
AT+CJOIN=1,0,10,8
```
After receiving `+CJOIN:OK`, send a test payload:
```at
AT+DTRX=0,1,4,AABBCCDD
```

---

## 📶 Option 2: Custom Point-to-Point (P2P) Firmware (IN865)

Use this workflow to build and flash direct P2P Ping-Pong firmware on the **India 865 MHz (IN865)** band without a gateway.

### 1. Set Region in `Makefile`
Edit `projects/ASR6601CB-EVAL/examples/lora/pingpong/Makefile` and replace `-DREGION_CN470` with `-DREGION_IN865`:
```makefile
\$(PROJECT)_DEFINES := -DCONFIG_DEBUG_UART=UART0 -DUSE_MODEM_LORA -DREGION_IN865
```

### 2. Update Radio Settings in `pingpong.c`
Edit `projects/ASR6601CB-EVAL/examples/lora/pingpong/src/pingpong.c` so both boards share identical long-range settings:
* `TX_OUTPUT_POWER`: `22` (22 dBm)
* `LORA_SPREADING_FACTOR`: `12` (SF12)
* `RX_TIMEOUT_VALUE`: `8000` (8000 ms)
* Turnaround delay: `DelayMs( 250 );` before `Radio.Send()`
* Print `RssiValue` and `SnrValue` in `case RX:` to track connection quality.

### 3. Compile the Binary
From the root `Ai-Thinker-LoRaWAN-Ra-08/` directory:
```bash
source build/envsetup.sh
cd projects/ASR6601CB-EVAL/examples/lora/pingpong
make clean && make
```
The compiled file is saved at `out/pingpong.bin`.

### 4. Flash Both Boards
1. Set the jumper cap to the **`RXD0`** side.
2. Enter bootloader mode: **Hold `IO2`** -> **press and release `RST`** -> **release `IO2`**.
3. From `projects/ASR6601CB-EVAL/examples/lora/pingpong/`, flash the binary:
   ```bash
   python3 ../../../../build/scripts/tremo_loader.py -p /dev/ttyUSB0 -b 921600 flash 0x08000000 out/pingpong.bin
   ```
4. Repeat steps 1–3 on your second Ra-08H board.

### 5. Monitor P2P Output
1. Keep the jumper cap on **`RXD0`** (do not move it to `LPRXD`).
2. Open the **Arduino IDE Serial Monitor** at **115200 baud** and press **`RST`** on both boards to view live `PING`/`PONG` replies, RSSI, and SNR values.

