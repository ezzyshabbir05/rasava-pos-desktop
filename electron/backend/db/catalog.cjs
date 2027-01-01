'use strict';

const { unixNow, parseJsonSafe, parseRfc3339Unix, safeNullStr, safeNullInt, safeBoolInt } = require('../utils.cjs');

module.exports = function attachCatalogMethods(LocalDb) {
  const p = LocalDb.prototype;

  p.saveCatalogBundle = function saveCatalogBundle(bundle) {
    if (!bundle || typeof bundle !== 'object') return;
    this.withTx((tx) => {
      tx.exec('PRAGMA defer_foreign_keys = ON;');

      const deleteOrder = [
        ['price_overrides', 'menu_item_price_overrides'],
        ['menu_item_addon_groups', 'menu_item_addon_groups'],
        ['addon_options', 'addon_options'],
        ['addon_groups', 'addon_groups'],
        ['menu_item_variations', 'menu_item_variations'],
        ['items', 'menu_items'],
        ['categories', 'menu_categories'],
        ['variation_templates', 'variation_templates'],
        ['menu_schedules', 'menu_schedules'],
      ];
      for (const [key, table] of deleteOrder) {
        if (Array.isArray(bundle[key])) {
          tx.exec(`DELETE FROM ${table}`);
        }
      }

      if (Array.isArray(bundle.menu_schedules)) {
        const st = tx.prepare('INSERT INTO menu_schedules (id, name, windows, is_active, version) VALUES (?, ?, ?, ?, ?)');
        for (const s of bundle.menu_schedules) {
          if (!s?.id || !s?.name) continue;
          st.run(s.id, s.name, s.windows !== undefined ? JSON.stringify(s.windows) : '[]', safeBoolInt(s.is_active, 1), s.version ?? 1);
        }
      }

      if (Array.isArray(bundle.variation_templates)) {
        const st = tx.prepare('INSERT INTO variation_templates (id, department, name, display_order, is_active, version) VALUES (?, ?, ?, ?, ?, ?)');
        for (const t of bundle.variation_templates) {
          if (!t?.id || !t?.name) continue;
          st.run(t.id, t.department || 'Portion', t.name, t.display_order ?? 1, safeBoolInt(t.is_active, 1), t.version ?? 1);
        }
      }

      if (Array.isArray(bundle.categories)) {
        const st = tx.prepare(
          'INSERT INTO menu_categories (id, name, description, image_url, schedule_id, display_order, is_active, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        );
        for (const c of bundle.categories) {
          if (!c?.id || !c?.name) continue;
          st.run(
            c.id, c.name, c.description || '', safeNullStr(c.image_url), safeNullStr(c.schedule_id),
            c.display_order ?? 1, safeBoolInt(c.is_active, 1), c.version ?? 1,
          );
        }
      }

      if (Array.isArray(bundle.items)) {
        const st = tx.prepare(`
          INSERT INTO menu_items
            (id, category_id, category_name, name, short_code, kot_print_name, barcode, mrp_minor,
             description, image_url, dietary_type, tags, prep_time_minutes, allow_decimals,
             base_price_minor, packing_charge_minor, packing_charge_mode, gst_rate_bps,
             is_tax_inclusive, hsn_sac_code, kitchen_station, schedule_id, has_variations,
             is_discountable, is_open_price, is_available, auto_turn_on_at, direct_inventory_item_id,
             display_order, is_active, version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const i of bundle.items) {
          if (!i?.id || !i?.name) continue;
          const kotPrint = typeof i.kot_print_name === 'string' && i.kot_print_name.trim() ? i.kot_print_name : null;
          const barcode = typeof i.barcode === 'string' && i.barcode.trim() ? i.barcode : null;
          const taxInc = i.is_tax_inclusive === true ? 1 : i.is_tax_inclusive === false ? 0 : null;
          st.run(
            i.id, i.category_id || '', i.category_name || '', i.name,
            safeNullStr(i.short_code), kotPrint, barcode, safeNullInt(i.mrp_minor),
            i.description || '', safeNullStr(i.image_url), i.dietary_type || 'VEG',
            i.tags !== undefined ? JSON.stringify(i.tags) : '[]',
            safeNullInt(i.prep_time_minutes), safeBoolInt(i.allow_decimals, 0),
            i.base_price_minor ?? 0, i.packing_charge_minor ?? 0,
            i.packing_charge_mode || 'PER_ITEM', i.gst_rate_bps ?? 500,
            taxInc, safeNullStr(i.hsn_sac_code), i.kitchen_station || 'KITCHEN',
            safeNullStr(i.schedule_id), safeBoolInt(i.has_variations, 0),
            safeBoolInt(i.is_discountable, 1), safeBoolInt(i.is_open_price, 0),
            safeBoolInt(i.is_available, 1), safeNullStr(i.auto_turn_on_at),
            safeNullStr(i.direct_inventory_item_id), i.display_order ?? 1,
            safeBoolInt(i.is_active, 1), i.version ?? 1,
          );
        }
        tx.exec(`
          UPDATE menu_items
          SET is_available = (
            SELECT q.is_available FROM pending_availability_updates q
            WHERE q.target_type = 'ITEM' AND q.target_id = menu_items.id
          ),
          auto_turn_on_at = (
            SELECT q.auto_turn_on_at FROM pending_availability_updates q
            WHERE q.target_type = 'ITEM' AND q.target_id = menu_items.id
          )
          WHERE id IN (SELECT target_id FROM pending_availability_updates WHERE target_type = 'ITEM')
        `);
      }

      if (Array.isArray(bundle.menu_item_variations)) {
        const st = tx.prepare(`
          INSERT INTO menu_item_variations
            (id, menu_item_id, template_id, department, name, short_code, barcode, mrp_minor, price_minor,
             packing_charge_minor, gst_rate_bps, kitchen_station, schedule_id, is_default,
             is_available, auto_turn_on_at, is_active, display_order, version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const v of bundle.menu_item_variations) {
          if (!v?.id || !v?.name) continue;
          const barcode = typeof v.barcode === 'string' && v.barcode.trim() ? v.barcode : null;
          st.run(
            v.id, v.menu_item_id || '', safeNullStr(v.template_id), safeNullStr(v.department),
            v.name, safeNullStr(v.short_code), barcode, safeNullInt(v.mrp_minor),
            v.price_minor ?? 0, safeNullInt(v.packing_charge_minor), safeNullInt(v.gst_rate_bps),
            safeNullStr(v.kitchen_station), safeNullStr(v.schedule_id),
            safeBoolInt(v.is_default, 0), safeBoolInt(v.is_available, 1),
            safeNullStr(v.auto_turn_on_at), safeBoolInt(v.is_active, 1),
            v.display_order ?? 1, v.version ?? 1,
          );
        }
        tx.exec(`
          UPDATE menu_item_variations
          SET is_available = (
            SELECT q.is_available FROM pending_availability_updates q
            WHERE q.target_type = 'VARIATION' AND q.target_id = menu_item_variations.id
          ),
          auto_turn_on_at = (
            SELECT q.auto_turn_on_at FROM pending_availability_updates q
            WHERE q.target_type = 'VARIATION' AND q.target_id = menu_item_variations.id
          )
          WHERE id IN (SELECT target_id FROM pending_availability_updates WHERE target_type = 'VARIATION')
        `);
      }

      if (Array.isArray(bundle.addon_groups)) {
        const st = tx.prepare(`
          INSERT INTO addon_groups
            (id, name, description, is_required, min_choices, max_choices, allow_repeat, max_qty_per_option, display_order, is_active, version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const g of bundle.addon_groups) {
          if (!g?.id || !g?.name) continue;
          const isReq = Boolean(g.is_required);
          const minChoices = Math.max(0, Number(g.min_choices ?? (isReq ? 1 : 0)) || 0);
          st.run(
            g.id, g.name, g.description || '', (isReq || minChoices >= 1) ? 1 : 0,
            minChoices, safeNullInt(g.max_choices), safeBoolInt(g.allow_repeat, 0),
            safeNullInt(g.max_qty_per_option), g.display_order ?? 1,
            safeBoolInt(g.is_active, 1), g.version ?? 1,
          );
        }
      }

      if (Array.isArray(bundle.addon_options)) {
        const st = tx.prepare(`
          INSERT INTO addon_options
            (id, addon_group_id, name, short_code, dietary_type, price_minor, is_default, is_available, auto_turn_on_at, is_active, display_order, version)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const a of bundle.addon_options) {
          if (!a?.id || !a?.name) continue;
          st.run(
            a.id, a.addon_group_id || '', a.name, safeNullStr(a.short_code),
            a.dietary_type || 'VEG', a.price_minor ?? 0, safeBoolInt(a.is_default, 0),
            safeBoolInt(a.is_available, 1), safeNullStr(a.auto_turn_on_at),
            safeBoolInt(a.is_active, 1), a.display_order ?? 1, a.version ?? 1,
          );
        }
        tx.exec(`
          UPDATE addon_options
          SET is_available = (
            SELECT q.is_available FROM pending_availability_updates q
            WHERE q.target_type = 'ADDON_OPTION' AND q.target_id = addon_options.id
          ),
          auto_turn_on_at = (
            SELECT q.auto_turn_on_at FROM pending_availability_updates q
            WHERE q.target_type = 'ADDON_OPTION' AND q.target_id = addon_options.id
          )
          WHERE id IN (SELECT target_id FROM pending_availability_updates WHERE target_type = 'ADDON_OPTION')
        `);
      }

      if (Array.isArray(bundle.menu_item_addon_groups)) {
        const st = tx.prepare(`
          INSERT INTO menu_item_addon_groups
            (id, menu_item_id, menu_item_variation_id, addon_group_id, min_choices_override, max_choices_override, allow_repeat_override, display_order)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const l of bundle.menu_item_addon_groups) {
          if (!l?.id) continue;
          const allowRep = l.allow_repeat_override === true ? 1 : l.allow_repeat_override === false ? 0 : null;
          st.run(
            l.id, l.menu_item_id || '', safeNullStr(l.menu_item_variation_id), l.addon_group_id || '',
            safeNullInt(l.min_choices_override), safeNullInt(l.max_choices_override),
            allowRep, l.display_order ?? 1,
          );
        }
      }

      if (Array.isArray(bundle.price_overrides)) {
        const st = tx.prepare(`
          INSERT INTO menu_item_price_overrides
            (id, outlet_id, menu_item_id, menu_item_variation_id, section_id, channel_code, price_minor, is_visible)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const o of bundle.price_overrides) {
          if (!o?.id) continue;
          const priceMinor = safeNullInt(o.price_minor);
          const isVisible = o.is_visible === undefined ? true : Boolean(o.is_visible);
          if (priceMinor === null && isVisible) continue;
          st.run(
            o.id, o.outlet_id || '', o.menu_item_id || '',
            safeNullStr(o.menu_item_variation_id), safeNullStr(o.section_id),
            safeNullStr(o.channel_code), priceMinor, isVisible ? 1 : 0,
          );
        }
      }
    });
  };

  p.saveTablesBundle = function saveTablesBundle(bundle) {
    if (!bundle || typeof bundle !== 'object') return;
    this.withTx((tx) => {
      tx.exec('PRAGMA defer_foreign_keys = ON;');
      if (Array.isArray(bundle.tables)) tx.exec('DELETE FROM dining_tables');
      if (Array.isArray(bundle.sections)) tx.exec('DELETE FROM floor_sections');

      if (Array.isArray(bundle.sections)) {
        const st = tx.prepare(
          'INSERT INTO floor_sections (id, outlet_id, name, display_order, is_active, version) VALUES (?, ?, ?, ?, ?, ?)',
        );
        for (const s of bundle.sections) {
          if (!s?.id || !s?.name) continue;
          st.run(s.id, s.outlet_id || '', s.name, s.display_order ?? 1, safeBoolInt(s.is_active, 1), s.version ?? 1);
        }
      }
      if (Array.isArray(bundle.tables)) {
        const st = tx.prepare(
          'INSERT INTO dining_tables (id, outlet_id, section_id, table_code, seat_capacity, display_order, is_active, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        );
        for (const t of bundle.tables) {
          if (!t?.id || !t?.table_code) continue;
          const sid = typeof t.section_id === 'string' && t.section_id ? t.section_id : null;
          st.run(t.id, t.outlet_id || '', sid, t.table_code, safeNullInt(t.seat_capacity), t.display_order ?? 1, safeBoolInt(t.is_active, 1), t.version ?? 1);
        }
      }
    });
  };

  p.autoRestoreExpiredUnavailable = function autoRestoreExpiredUnavailable(nowTs = unixNow()) {
    let restored = 0;
    const targets = [
      ['ITEM', 'menu_items'],
      ['VARIATION', 'menu_item_variations'],
      ['ADDON_OPTION', 'addon_options'],
    ];
    for (const [targetType, table] of targets) {
      const rows = this.conn.prepare(
        `SELECT id, auto_turn_on_at FROM ${table} WHERE is_available = 0 AND auto_turn_on_at IS NOT NULL`,
      ).all();
      for (const r of rows) {
        const exp = parseRfc3339Unix(r.auto_turn_on_at);
        if (exp !== null && exp <= nowTs) {
          this.conn.prepare(`UPDATE ${table} SET is_available = 1, auto_turn_on_at = NULL WHERE id = ?`).run(r.id);
          this.conn.prepare(
            'DELETE FROM pending_availability_updates WHERE target_type = ? AND target_id = ? AND is_available = 0',
          ).run(targetType, r.id);
          restored += 1;
        }
      }
    }
    return restored;
  };

  p.loadMenuPayload = function loadMenuPayload() {
    this.autoRestoreExpiredUnavailable(unixNow());
    const c = this.conn;

    const menu_schedules = c.prepare(
      'SELECT id, name, windows, is_active, version FROM menu_schedules WHERE is_active = 1 ORDER BY name ASC',
    ).all().map((r) => ({ ...r, windows: parseJsonSafe(r.windows, []), is_active: r.is_active !== 0 }));

    const variation_templates = c.prepare(
      'SELECT id, department, name, display_order, is_active, version FROM variation_templates WHERE is_active = 1 ORDER BY department ASC, display_order ASC, name ASC',
    ).all().map((r) => ({ ...r, is_active: r.is_active !== 0 }));

    const categories = c.prepare(
      'SELECT id, name, description, image_url, schedule_id, display_order, is_active, version FROM menu_categories WHERE is_active = 1 ORDER BY display_order ASC, name ASC',
    ).all().map((r) => ({ ...r, is_active: r.is_active !== 0 }));

    const addon_groups = c.prepare(
      'SELECT id, name, description, is_required, min_choices, max_choices, allow_repeat, max_qty_per_option, display_order, is_active, version FROM addon_groups WHERE is_active = 1 ORDER BY display_order ASC, name ASC',
    ).all().map((r) => ({ ...r, is_required: r.is_required !== 0, allow_repeat: r.allow_repeat !== 0, is_active: r.is_active !== 0 }));

    const addon_options = c.prepare(
      'SELECT id, addon_group_id, name, short_code, dietary_type, price_minor, is_default, is_available, auto_turn_on_at, is_active, display_order, version FROM addon_options WHERE is_active = 1 ORDER BY display_order ASC, name ASC',
    ).all().map((r) => ({ ...r, is_default: r.is_default !== 0, is_available: r.is_available !== 0, is_active: r.is_active !== 0 }));

    const menu_item_addon_groups = c.prepare(
      'SELECT id, menu_item_id, menu_item_variation_id, addon_group_id, min_choices_override, max_choices_override, allow_repeat_override, display_order FROM menu_item_addon_groups ORDER BY display_order ASC',
    ).all().map((r) => ({
      ...r,
      allow_repeat_override: r.allow_repeat_override === null ? null : r.allow_repeat_override !== 0,
    }));

    const items = c.prepare(`
      SELECT id, category_id, category_name, name, short_code, kot_print_name, barcode, mrp_minor,
             description, image_url, dietary_type, tags, prep_time_minutes, allow_decimals,
             base_price_minor, packing_charge_minor, packing_charge_mode, gst_rate_bps,
             is_tax_inclusive, hsn_sac_code, kitchen_station, schedule_id, has_variations,
             is_discountable, is_open_price, is_available, auto_turn_on_at, direct_inventory_item_id,
             display_order, is_active, version
      FROM menu_items
      WHERE is_active = 1
      ORDER BY display_order ASC, category_name ASC, name ASC
    `).all().map((r) => ({
      ...r,
      tags: parseJsonSafe(r.tags, []),
      allow_decimals: r.allow_decimals !== 0,
      is_tax_inclusive: r.is_tax_inclusive === null ? null : r.is_tax_inclusive !== 0,
      has_variations: r.has_variations !== 0,
      is_discountable: r.is_discountable !== 0,
      is_open_price: r.is_open_price !== 0,
      is_available: r.is_available !== 0,
      is_active: r.is_active !== 0,
    }));

    const menu_item_variations = c.prepare(
      'SELECT id, menu_item_id, template_id, department, name, short_code, barcode, mrp_minor, price_minor, packing_charge_minor, gst_rate_bps, kitchen_station, schedule_id, is_default, is_available, auto_turn_on_at, is_active, display_order, version FROM menu_item_variations WHERE is_active = 1 ORDER BY display_order ASC, name ASC',
    ).all().map((r) => ({
      ...r,
      is_default: r.is_default !== 0,
      is_available: r.is_available !== 0,
      is_active: r.is_active !== 0,
    }));

    const price_overrides = c.prepare(
      'SELECT id, outlet_id, menu_item_id, menu_item_variation_id, section_id, channel_code, price_minor, is_visible FROM menu_item_price_overrides',
    ).all().map((r) => ({ ...r, is_visible: r.is_visible !== 0 }));

    return {
      menu_schedules,
      variation_templates,
      categories,
      addon_groups,
      addon_options,
      menu_item_addon_groups,
      items,
      menu_item_variations,
      price_overrides,
    };
  };

  p.loadFloorplanPayload = function loadFloorplanPayload() {
    const sections = this.conn.prepare(
      'SELECT id, outlet_id, name, display_order, is_active, version FROM floor_sections WHERE is_active = 1 ORDER BY display_order ASC, name ASC',
    ).all().map((r) => ({ ...r, is_active: r.is_active !== 0 }));
    const tables = this.conn.prepare(
      'SELECT id, outlet_id, section_id, table_code, seat_capacity, display_order, is_active, version FROM dining_tables WHERE is_active = 1 ORDER BY display_order ASC, table_code ASC',
    ).all().map((r) => ({ ...r, is_active: r.is_active !== 0 }));
    return { sections, tables };
  };

  p.setTargetAvailability = function setTargetAvailability(targetType, targetId, isAvailable, autoTurnOnAt) {
    const nextAuto = isAvailable ? null : (autoTurnOnAt ?? null);
    const table =
      targetType === 'VARIATION'
        ? 'menu_item_variations'
        : targetType === 'ADDON_OPTION'
          ? 'addon_options'
          : 'menu_items';
    const info = this.conn.prepare(
      `UPDATE ${table} SET is_available = ?, auto_turn_on_at = ? WHERE id = ?`,
    ).run(isAvailable ? 1 : 0, nextAuto, targetId);
    return Number(info.changes) > 0;
  };

  p.queuePendingAvailability = function queuePendingAvailability(targetType, targetId, isAvailable, autoTurnOnAt, updatedAt) {
    const nextAuto = isAvailable ? null : (autoTurnOnAt ?? null);
    this.conn.prepare(`
      INSERT INTO pending_availability_updates (target_type, target_id, is_available, auto_turn_on_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(target_type, target_id) DO UPDATE SET
        is_available = excluded.is_available,
        auto_turn_on_at = excluded.auto_turn_on_at,
        updated_at = excluded.updated_at
    `).run(targetType, targetId, isAvailable ? 1 : 0, nextAuto, updatedAt);
  };

  p.listPendingAvailability = function listPendingAvailability() {
    return this.conn.prepare(
      'SELECT target_type, target_id, is_available, auto_turn_on_at FROM pending_availability_updates ORDER BY updated_at ASC',
    ).all().map((r) => ({
      target_type: r.target_type,
      target_id: r.target_id,
      is_available: r.is_available !== 0,
      auto_turn_on_at: r.auto_turn_on_at,
    }));
  };

  p.clearPendingAvailability = function clearPendingAvailability(targetType, targetId) {
    this.conn.prepare(
      'DELETE FROM pending_availability_updates WHERE target_type = ? AND target_id = ?',
    ).run(targetType, targetId);
  };

  p.recordPendingAvailabilityError = function recordPendingAvailabilityError(targetType, targetId, err) {
    this.conn.prepare(
      'UPDATE pending_availability_updates SET attempts = attempts + 1, last_error = ? WHERE target_type = ? AND target_id = ?',
    ).run(String(err || ''), targetType, targetId);
  };

  p.activeMenuItemCount = function activeMenuItemCount() {
    const row = this.conn.prepare('SELECT COUNT(*) AS c FROM menu_items WHERE is_active = 1').get();
    return row ? Number(row.c) : 0;
  };
};
