// SPDX-License-Identifier: GPL-2.0-only
/* Copyright (C) 2026 Enceka <enceka@yeah.net> */
#include <linux/module.h>
#include <linux/regmap.h>
#include <linux/spi/spi.h>
#include <linux/unaligned.h>

#define ZX201_ID_REG 0x4c
#define ZX201_ID 0x201d

/* The address and read data phases require separate chip-select cycles. */
static int zx201_reg_read(void *context, unsigned int reg, unsigned int *value)
{
	struct spi_device *spi = context;
	u8 address[] = { reg >> 17, reg >> 9, reg >> 1, (reg & 1) << 7 };
	u8 data[4];
	struct spi_transfer transfer = { .tx_buf = address, .len = sizeof(address) };
	struct spi_message message;
	int ret;

	ret = spi_bus_lock(spi->controller);
	if (ret)
		return ret;
	spi_message_init_with_transfers(&message, &transfer, 1);
	ret = spi_sync_locked(spi, &message);
	if (!ret) {
		transfer.tx_buf = NULL;
		transfer.rx_buf = data;
		spi_message_init_with_transfers(&message, &transfer, 1);
		ret = spi_sync_locked(spi, &message);
	}
	spi_bus_unlock(spi->controller);
	if (!ret)
		*value = get_unaligned_be32(data);
	return ret;
}

static int zx201_reg_write(void *context, unsigned int reg, unsigned int value)
{
	struct spi_device *spi = context;
	u8 data[8] = { reg >> 17, reg >> 9, reg >> 1, ((reg & 1) << 7) | 0x40 };

	put_unaligned_be32(value, data + 4);
	return spi_write(spi, data, sizeof(data));
}

static const struct regmap_config zx201_regmap_config = {
	.reg_bits = 25,
	.val_bits = 32,
	.max_register = 0x1ffffff,
	.reg_read = zx201_reg_read,
	.reg_write = zx201_reg_write,
	.cache_type = REGCACHE_NONE,
};

static int zx201_probe(struct spi_device *spi)
{
	struct regmap *regmap;
	unsigned int id;
	int ret;

	regmap = devm_regmap_init(&spi->dev, NULL, spi, &zx201_regmap_config);
	if (IS_ERR(regmap))
		return dev_err_probe(&spi->dev, PTR_ERR(regmap), "regmap setup failed\n");
	ret = regmap_read(regmap, ZX201_ID_REG, &id);
	if (ret)
		return dev_err_probe(&spi->dev, ret, "chip ID read failed\n");
	if ((id >> 16) != ZX201_ID)
		return dev_err_probe(&spi->dev, -ENODEV, "unexpected chip ID %08x\n", id);
	dev_info(&spi->dev, "ZX279201 management interface, chip ID %08x\n", id);
	return 0;
}

static const struct of_device_id zx201_of_match[] = {
	{ .compatible = "zte,zx279201" },
	{ }
};
MODULE_DEVICE_TABLE(of, zx201_of_match);
static const struct spi_device_id zx201_spi_ids[] = {
	{ "zx279201" },
	{ }
};
MODULE_DEVICE_TABLE(spi, zx201_spi_ids);
static struct spi_driver zx201_driver = {
	.driver = {
		.name = "zx279201",
		.of_match_table = zx201_of_match,
	},
	.probe = zx201_probe,
	.id_table = zx201_spi_ids,
};
module_spi_driver(zx201_driver);
MODULE_DESCRIPTION("ZTE ZX279201 companion management interface");
MODULE_AUTHOR("Enceka <enceka@yeah.net>");
MODULE_LICENSE("GPL");
