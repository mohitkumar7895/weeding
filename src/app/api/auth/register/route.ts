import { NextRequest, NextResponse } from 'next/server';
import { query, transaction } from '@/lib/db';
import { hashPassword, signToken, logAudit } from '@/lib/auth';
import { AuthRegisterSchema } from '@/lib/validation';
import { checkRateLimit, getClientIp, safeErrorResponse } from '@/lib/security';
import { findVendorCategory } from '@/lib/vendorCategories';

export async function POST(req: NextRequest) {
  try {
    const ip = getClientIp(req);
    // Rate limit: 15 registration attempts per 5 minutes
    if (!checkRateLimit(`register_${ip}`, 15, 300000)) {
      return NextResponse.json(
        { success: false, message: 'Too many registration attempts. Please try again later.' },
        { status: 429 }
      );
    }

    const body = await req.json();
    
    // Partially validate with Zod
    const parsed = AuthRegisterSchema.parse({
      email: typeof body.email === 'string' ? body.email.trim().toLowerCase() : body.email,
      password: body.password,
      name: typeof body.name === 'string' ? body.name.trim() : body.name,
      role: body.role || 'CUSTOMER',
    });

    const { name, email, password, role } = parsed;
    
    // Extract rest of body manually
    const {
      phone,
      otp,
      otpToken,
      businessName,
      business_name,
      categoryId,
      category_id,
      city = 'Delhi NCR',
      address,
      description,
      starting_price,
      startingPrice,
    } = body;

    const normalizedEmail = email.trim().toLowerCase();
    const rawPhone = phone ? String(phone).replace(/[^0-9+]/g, '').trim() : '';
    const normalizedPhone = rawPhone.length > 0 ? rawPhone.slice(0, 50) : null;
    const normalizedCity = String(city || 'Delhi NCR').trim().slice(0, 50) || 'Delhi NCR';
    const finalBusinessName = String(business_name || businessName || name).trim().slice(0, 191);
    const requestedCategory = String(category_id || categoryId || 'cat_photographers').trim();
    const resolvedCategoryId = findVendorCategory(requestedCategory)?.id || requestedCategory || 'cat_photographers';
    const parsedPrice = parseFloat(starting_price || startingPrice || '15000');
    const finalStartingPrice = Number.isFinite(parsedPrice) && parsedPrice >= 0
      ? Math.min(99999999.99, parsedPrice)
      : 15000.00;

    if (role === 'VENDOR') {
      if (!normalizedPhone || normalizedPhone.replace(/\D/g, '').length < 10) {
        return NextResponse.json({ success: false, message: 'Valid 10-digit mobile number is required for vendor registration' }, { status: 400 });
      }
      if (!finalBusinessName || finalBusinessName.length < 2) {
        return NextResponse.json({ success: false, message: 'Valid business name is required' }, { status: 400 });
      }
    }

    // If OTP was provided, verify and consume it
    if (otp) {
      const { consumeOtp } = await import('@/services/otpService');
      const consumeResult = await consumeOtp(normalizedEmail, otp, 'REGISTER', otpToken);
      if (!consumeResult.success) {
        return NextResponse.json({ success: false, message: consumeResult.message }, { status: 400 });
      }
    }

    const userId = 'usr_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const passwordHash = await hashPassword(password);
    const userRole = role === 'VENDOR' ? 'VENDOR' : 'CUSTOMER';
    let assignedVendorId: string | undefined = undefined;
    let assignedProfileId: string | undefined = undefined;

    // Check if email or phone already exists before starting transaction
    const existingUsers = await query<any[]>(
      normalizedPhone
        ? 'SELECT id, email, phone FROM users WHERE LOWER(TRIM(email)) = ? OR TRIM(IFNULL(phone, "")) = ? LIMIT 1'
        : 'SELECT id, email, phone FROM users WHERE LOWER(TRIM(email)) = ? LIMIT 1',
      normalizedPhone ? [normalizedEmail, normalizedPhone] : [normalizedEmail]
    );

    if (existingUsers.length > 0) {
      const conflict = existingUsers[0];
      if (String(conflict.email || '').trim().toLowerCase() === normalizedEmail) {
        return NextResponse.json({ success: false, message: 'An account with this email already exists' }, { status: 409 });
      }
      return NextResponse.json(
        { success: false, message: 'An account with this mobile number already exists. Please use a different mobile number or sign in.' },
        { status: 409 }
      );
    }

    let finalCategoryId = resolvedCategoryId;
    if (userRole === 'VENDOR') {
      const catRows = await query<any[]>('SELECT id FROM categories WHERE id = ? LIMIT 1', [resolvedCategoryId]);
      if (catRows.length === 0) {
        const fallbackCats = await query<any[]>('SELECT id FROM categories ORDER BY display_order ASC LIMIT 1');
        if (fallbackCats.length > 0) {
          finalCategoryId = fallbackCats[0].id;
        }
      }
    }

    try {
      await transaction(async (conn) => {
        // 1. Insert into users (auto-verified upon registration)
        await conn.query(
          `INSERT INTO users (id, email, phone, password_hash, name, role, status, email_verified, phone_verified)
           VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', true, true)`,
          [userId, normalizedEmail, normalizedPhone, passwordHash, name, userRole]
        );

        // 2. Default Privacy Settings
        await conn.query(
          `INSERT INTO privacy_settings (id, user_id, phone_visibility, email_visibility, income_visibility, photos_visibility, family_visibility)
           VALUES (?, ?, 'MATCHED_ONLY', 'PRIVATE', 'MATCHED_ONLY', 'PUBLIC', 'MATCHED_ONLY')`,
          [`priv_${userId}`, userId]
        );

        // 3. User Consent for Terms & Privacy
        await conn.query(
          `INSERT INTO user_consents (id, user_id, consent_type, consent_version, is_granted)
           VALUES (?, ?, 'TERMS_OF_SERVICE', 'v1.0', TRUE),
                  (?, ?, 'PRIVACY_POLICY', 'v1.0', TRUE)`,
          [`cns_terms_${userId}`, userId, `cns_priv_${userId}`, userId]
        );

        // 4. Role-specific profile initialization (auto-verified without admin approval)
        if (userRole === 'CUSTOMER') {
          assignedProfileId = `prof_${userId}`;
          await conn.query(
            `INSERT INTO customer_profiles (
               id, user_id, gender, date_of_birth, height_cm, marital_status, religion,
               education, profession, annual_income, state, city, about_me, verification_status, profile_visibility
             ) VALUES (?, ?, 'OTHER', '1998-01-01', 165, 'NEVER_MARRIED', 'Hindu', 'Graduate', 'Professional', 1200000.00, 'Delhi', ?, 'Hello, I am looking for a life partner on WedWithMe.', 'VERIFIED', 'PUBLIC')`,
            [assignedProfileId, userId, normalizedCity]
          );

          // Partner preference
          await conn.query(
            `INSERT INTO partner_preferences (id, profile_id, min_age, max_age, min_height_cm, max_height_cm, preferred_religions, min_income, preferred_locations)
             VALUES (?, ?, 21, 35, 150, 190, 'Hindu', 800000.00, ?)`,
            [`pref_${assignedProfileId}`, assignedProfileId, normalizedCity]
          );
        } else if (userRole === 'VENDOR') {
          assignedVendorId = `ven_${userId}`;
          await conn.query(
            `INSERT INTO vendors (id, user_id, business_name, category_id, city, address, description, starting_price, verification_status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'VERIFIED')`,
            [
              assignedVendorId,
              userId,
              finalBusinessName,
              finalCategoryId,
              normalizedCity,
              address || null,
              description || null,
              finalStartingPrice,
            ]
          );

          // Initialize Vendor Onboarding Record as auto-approved
          await conn.query(
            `INSERT INTO vendor_onboarding (id, vendor_id, status, checklist_json, submitted_at, approved_at)
             VALUES (?, ?, 'APPROVED', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
            [
              `onb_${assignedVendorId}`,
              assignedVendorId,
              JSON.stringify({
                business_profile: true,
                documents_uploaded: false,
                pan_uploaded: false,
                bank_details: false,
                packages_configured: false,
              }),
            ]
          );

          // Synchronize primary category into vendor_categories mapping
          const vcId = 'vc_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9);
          await conn.query(
            `INSERT IGNORE INTO vendor_categories (id, vendor_id, category_id, is_primary)
             VALUES (?, ?, ?, TRUE)`,
            [vcId, assignedVendorId, finalCategoryId]
          );
        }
      });
    } catch (dbErr: any) {
      if (dbErr?.code === 'ER_DUP_ENTRY') {
        const msg = String(dbErr.message || '').toLowerCase();
        if (msg.includes('phone')) {
          return NextResponse.json(
            { success: false, message: 'An account with this mobile number already exists. Please use a different mobile number or sign in.' },
            { status: 409 }
          );
        }
        return NextResponse.json(
          { success: false, message: 'An account with this email already exists' },
          { status: 409 }
        );
      }
      throw dbErr;
    }

    await logAudit({
      userId,
      role: userRole,
      action: 'USER_REGISTERED',
      entityType: 'User',
      entityId: userId,
      newValues: { email, name, role: userRole },
    });

    const userObj = {
      id: userId,
      email: email.toLowerCase(),
      name,
      role: userRole,
      vendor_id: assignedVendorId,
      vendorId: assignedVendorId,
      profile_id: assignedProfileId,
      customerProfileId: assignedProfileId,
      business_name: userRole === 'VENDOR' ? finalBusinessName : undefined,
    };

    // Generate JWT token for immediate login upon registration (both customers and vendors)
    const token = signToken({
      id: userId,
      email: email.toLowerCase(),
      name,
      role: userRole,
      vendor_id: assignedVendorId,
      profile_id: assignedProfileId,
    });

    const response = NextResponse.json({
      success: true,
      message: 'Registration successful. Your account is verified and ready.',
      user: userObj,
      data: { user: userObj },
    });

    response.cookies.set('wwm_auth_token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 7, // 7 days
    });

    response.cookies.set(
      'wwm_ui',
      encodeURIComponent(JSON.stringify({ name, role: userRole })),
      {
        httpOnly: false,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge: 60 * 60 * 24 * 7,
      }
    );

    return response;
  } catch (error: any) {
    return safeErrorResponse(error, 'Registration failed');
  }
}
