import {BadRequestException,ConflictException} from '@nestjs/common';
import type {PoolClient} from 'pg';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * How a service is delivered (schema CHECK on service_offers.delivery_mode).
 * `online` needs no city; every in-person mode is published in one city so
 * local search (ADR-0002) can find it. A street address (location) is a
 * separate, later step and stays empty here.
 */
export const OFFER_DELIVERY_MODES=['online','at_location','at_customer','hybrid'] as const;
export type OfferDeliveryMode=typeof OFFER_DELIVERY_MODES[number];
export type OfferDelivery={deliveryMode:OfferDeliveryMode;cityId:string|null};

/** Optional `delivery_mode`/`city_id` body fields; omitted means online. */
export function parseOfferDelivery(mode:unknown,city:unknown):OfferDelivery{
  const deliveryMode=mode===undefined?'online':mode;
  if(typeof deliveryMode!=='string'||!(OFFER_DELIVERY_MODES as readonly string[]).includes(deliveryMode))
    throw new BadRequestException('Invalid draft offer');
  if(deliveryMode==='online'){
    if(city!==undefined&&city!==null)throw new BadRequestException('Online offer has no city');
    return {deliveryMode:'online',cityId:null};
  }
  if(typeof city!=='string'||!UUID.test(city))
    throw new BadRequestException('In-person offer requires city_id');
  return {deliveryMode:deliveryMode as OfferDeliveryMode,cityId:city.toLowerCase()};
}

export async function requireKnownCity(db:Pick<PoolClient,'query'>,cityId:string|null):Promise<void>{
  if(cityId===null)return;
  const found=await db.query('SELECT 1 FROM cities WHERE id=$1::uuid',[cityId]);
  if(found.rows.length!==1)throw new ConflictException('City unavailable');
}

/**
 * Public contact channels of an offer (docs/ru/04: at least one working
 * channel). Phone/WhatsApp/links need verified seller data that does not
 * exist yet, so new drafts get the one channel the platform already runs end
 * to end: a request through Services (`guest_request`). Older drafts with
 * empty contacts stay activatable so nothing already in review breaks.
 */
export const GUEST_REQUEST_CONTACTS_JSON='{"methods":["guest_request"]}';
export const ALLOWED_CONTACTS_SQL="contacts IN ('{}'::jsonb,'"+GUEST_REQUEST_CONTACTS_JSON+"'::jsonb)";

/** SQL predicate (alias-free) shared by moderation intake and activation. */
export const ACTIVATABLE_DELIVERY_SQL=
  "((delivery_mode='online' AND city_id IS NULL) OR "+
  "(delivery_mode IN ('at_location','at_customer','hybrid') AND city_id IS NOT NULL)) "+
  "AND location_id IS NULL AND "+ALLOWED_CONTACTS_SQL;

export function isActivatableDelivery(row:{
  delivery_mode:string;city_id:string|null;location_id:string|null;contacts_allowed:boolean;
}):boolean{
  if(row.location_id!==null||row.contacts_allowed!==true)return false;
  if(row.delivery_mode==='online')return row.city_id===null;
  return ['at_location','at_customer','hybrid'].includes(row.delivery_mode)&&row.city_id!==null;
}
