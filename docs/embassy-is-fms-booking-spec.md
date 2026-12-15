# Embassy change request: `is_fms_booking` on locations

**For:** Embassy (IFMS) backend + Angular developers
**From:** FMS team (Facility Management System)
**Date:** 2026-12-15
**Size:** 1 column, 2 controllers, 1 Angular form. No existing behaviour changes while the flag is 0.

## Why

FMS mirrors Embassy locations as its own "facilities" and lets employees book a room
and order pantry items for it. To avoid double booking, **each room must have exactly
one booking owner**: Embassy's booking module, or FMS. Embassy stays the master of
locations, so the decision belongs on the Embassy Location screen.

FMS only **reads** the flag. Until the column exists, FMS treats every room as
"booked in Embassy" and allows no booking on its side.

## 1. Database

Table: `0_org_pc_locations`

| Column | Type | Default | Meaning |
|---|---|---|---|
| `is_fms_booking` | `TINYINT(1) NOT NULL` | `0` | `0` = room is booked in Embassy (as today). `1` = room is booked in FMS; Embassy's booking pickers hide it. |

Place it after `is_booking`. It is independent of `is_booking` (your own module's flag).
The column name must be exactly `is_fms_booking`; FMS's sync reads that name.

```sql
ALTER TABLE `0_org_pc_locations`
  ADD COLUMN `is_fms_booking` TINYINT(1) NOT NULL DEFAULT 0 AFTER `is_booking`;
```

Laravel migration (guarded, idempotent):

```php
<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * Locations — which system takes the room bookings.
 *
 * The Facility Management System (FMS) mirrors Embassy locations as its
 * facilities. `is_fms_booking` marks a room whose bookings are taken in FMS
 * instead of Embassy's own booking module:
 *
 *   0  (default) room is booked in Embassy, exactly as today
 *   1  room is booked in FMS; Embassy's booking pickers hide it
 *
 * Independent of `is_booking` (Embassy's own module). Set from the Location
 * add/edit screen ("Book via FMS ?"). FMS only reads it. Idempotent.
 */
return new class extends Migration
{
    public function up(): void
    {
        if (!Schema::hasTable('0_org_pc_locations') || Schema::hasColumn('0_org_pc_locations', 'is_fms_booking')) {
            return;
        }
        DB::statement('ALTER TABLE `0_org_pc_locations` ADD COLUMN `is_fms_booking` TINYINT(1) NOT NULL DEFAULT 0 AFTER `is_booking`');
    }

    public function down(): void
    {
        if (Schema::hasColumn('0_org_pc_locations', 'is_fms_booking')) {
            DB::statement('ALTER TABLE `0_org_pc_locations` DROP COLUMN `is_fms_booking`');
        }
    }
};
```

## 2. Backend (`embassy-backend`)

`app/Http/Controllers/Setups/Organisation/LocationController.php`

| Method | Change |
|---|---|
| `getLocations` | add `loc.is_fms_booking` to the select; map it to `Yes`/`No` like `is_booking` |
| `addLocations` | when the request carries `is_fms_booking`, save `1`/`0` (only when sent, so older clients do not reset it) |
| `editLocations` | add `is_fms_booking` to the select so the edit form can show it |
| `getLocationBookingList` | add `->where('is_fms_booking', 0)` so rooms booked in FMS disappear from Embassy's booking list |

`app/Http/Controllers/Communication/WorkplaceBookingController.php`

| Method | Change |
|---|---|
| `getPcLoc` (room picker) | add `->where('loc.is_fms_booking', 0)` |
| `getFloorLocationList` (room picker) | add `->where('loc.is_fms_booking', 0)` |

Do **not** add the filter to the validation lookups inside `addWorkPlace` / `editWorkPlaceAction`;
an existing Embassy scope on a room that later moves to FMS must still open for edit.

## 3. Frontend (`ng-embassy`)

Component: `.../pc-locations/components/locations/locations.component.{ts,html}`

| Where | Change |
|---|---|
| Form group | new control `is_fms_booking`, default `'0'` (not required) |
| Add/edit form | dropdown **"Book via FMS ?"** (Yes / No) right after "Is Booking Enable ?", reusing `selectDropDown`; helper text "Yes = booked in FMS; hidden from Embassy booking." |
| Submit (`FormData`) | append `is_fms_booking` |
| Edit (`patchValue`) | set `is_fms_booking` from `data.res.is_fms_booking` |
| Reset on close | `is_fms_booking: '0'` |
| Locations table | new column "Book via FMS ?" showing Yes/No; bump the empty-row `colspan` by one |

## 4. Acceptance checks

1. `php artisan migrate` adds the column; running it twice is a no-op.
2. Create a location with "Book via FMS ? = Yes": row has `is_fms_booking = 1`; the list shows "Yes".
3. Edit that location without touching the field: value stays `1`.
4. Embassy booking room pickers (`get-locations-list-booking/{floor}`, workplace booking) no longer list that room; a room with `0` is listed as before.
5. Old clients that do not send the field: inserts get `0`, edits leave the value unchanged.

## 5. What FMS does with it

FMS's nightly sync reads `is_fms_booking` per location. `1` makes the room bookable in FMS;
`0` (or the column missing) makes it visible in FMS masters but not bookable. Nothing else on
the Embassy side is read or written for this feature.

---

## Appendix: ready patch (same change, as a diff)

Taken from our local copies of both repos; apply as-is or use as reference.

### embassy-backend

```diff
diff --git a/app/Http/Controllers/Communication/WorkplaceBookingController.php b/app/Http/Controllers/Communication/WorkplaceBookingController.php
index 010b314e8..369af03df 100644
--- a/app/Http/Controllers/Communication/WorkplaceBookingController.php
+++ b/app/Http/Controllers/Communication/WorkplaceBookingController.php
@@ -78,4 +78,5 @@ public function getPcLoc(Request $request,$pc_id){
             )
             ->where('loc.is_booking',1)
+            ->where('loc.is_fms_booking',0) // rooms booked in FMS are not offered here
             ->where('loc.pc_id',$pc_id)
             ->where('loc.status',1)
@@ -674,4 +675,5 @@ function getFloorLocationList(Request $request){
             ->where('loc.building_id',$input['building_id'])
             ->where('loc.is_booking',1)
+            ->where('loc.is_fms_booking',0) // rooms booked in FMS are not offered here
             ->where('loc.status',1)
             ->where('loc.trash',0)
diff --git a/app/Http/Controllers/Setups/Organisation/LocationController.php b/app/Http/Controllers/Setups/Organisation/LocationController.php
index 1843154d3..93c13226a 100644
--- a/app/Http/Controllers/Setups/Organisation/LocationController.php
+++ b/app/Http/Controllers/Setups/Organisation/LocationController.php
@@ -367,5 +367,5 @@ public function getLocations(Request $request)
 
         $results = DB::table('0_org_pc_locations AS loc')
-                        ->select('loc.qr_code','loc.location_desc','loc.food_qr_code','loc.img1','loc.img2','loc.img3','fl.floor_name','fl.floor_desc','bl.building_name','bl.building_desc','loc.status','blk.block_name','blk.block_desc','loc.id As location_id','loc.is_food_enable','loc.is_multiple_meal','loc.is_manage_by_sodexo','loc.is_booking','loc.meal_seat_occupancy','loc.is_pntry','loc.is_food_serving','loc.pc_id','loc.is_req_asst_allwd','loc.pntry_mngr_id','loc.is_meal_consumption','loc.meal_consumption_method','loc.location_description','loc.is_ppm')
+                        ->select('loc.qr_code','loc.location_desc','loc.food_qr_code','loc.img1','loc.img2','loc.img3','fl.floor_name','fl.floor_desc','bl.building_name','bl.building_desc','loc.status','blk.block_name','blk.block_desc','loc.id As location_id','loc.is_food_enable','loc.is_multiple_meal','loc.is_manage_by_sodexo','loc.is_booking','loc.is_fms_booking','loc.meal_seat_occupancy','loc.is_pntry','loc.is_food_serving','loc.pc_id','loc.is_req_asst_allwd','loc.pntry_mngr_id','loc.is_meal_consumption','loc.meal_consumption_method','loc.location_description','loc.is_ppm')
                         ->leftJoin('0_org_pc_floor As fl','fl.id','loc.floor_id')
                         ->leftJoin('0_org_pc_building As bl','bl.id','fl.building_id')
@@ -421,4 +421,9 @@ public function getLocations(Request $request)
                 $results[$key]->is_booking = 'Yes';
             }
+            if(empty($results[$key]->is_fms_booking)){
+                $results[$key]->is_fms_booking = 'No';
+            }else{
+                $results[$key]->is_fms_booking = 'Yes';
+            }
             if($results[$key]->is_ppm=='0'){
                 $results[$key]->is_ppm = 'No';
@@ -564,4 +569,7 @@ public function addLocations(Request $request, $locId = '')
         $data['is_manage_by_sodexo'] = $inputs['is_manage_by_sodexo'];
         $data['is_booking'] = $inputs['is_booking'];
+        if(isset($inputs['is_fms_booking'])){ // room booked in FMS, not in Embassy's booking module
+            $data['is_fms_booking'] = ($inputs['is_fms_booking'] == 1) ? 1 : 0;
+        }
         $data['is_pntry'] = $inputs['is_pntry'];
         $data['is_food_serving'] = $inputs['is_food_serving'];
@@ -682,5 +690,5 @@ public function editLocations($id)
     {
         $res = DB::table('0_org_pc_locations')
-                        ->select('floor_id','location_desc','id','block_id','pc_id','building_id','img1','img2','img3','meal_seat_occupancy','is_multiple_meal','is_food_enable','is_manage_by_sodexo','is_booking','is_pntry','is_food_serving','is_req_asst_allwd','pntry_mngr_id','is_meal_consumption','meal_consumption_method','location_description','is_ppm')
+                        ->select('floor_id','location_desc','id','block_id','pc_id','building_id','img1','img2','img3','meal_seat_occupancy','is_multiple_meal','is_food_enable','is_manage_by_sodexo','is_booking','is_fms_booking','is_pntry','is_food_serving','is_req_asst_allwd','pntry_mngr_id','is_meal_consumption','meal_consumption_method','location_description','is_ppm')
                         ->where('id','=',$id)->first();
         if ($res==null) {
@@ -994,5 +1002,5 @@ public function getLocationList($id)
     public function getLocationBookingList($id)
     {
-        $res = DB::table('0_org_pc_locations')->select('location_desc AS label','id AS value','meal_seat_occupancy as occupancy')->where('floor_id','=',$id)->where('is_booking','=',1)->where('status','=',1)->where('trash','=',0)->get();
+        $res = DB::table('0_org_pc_locations')->select('location_desc AS label','id AS value','meal_seat_occupancy as occupancy')->where('floor_id','=',$id)->where('is_booking','=',1)->where('is_fms_booking','=',0)->where('status','=',1)->where('trash','=',0)->get();
         if(count($res)!='0'){
             return response()->json(['msg' => trans('Data Found'),'status' => true,'data'=>$res]);
```

### ng-embassy

```diff
diff --git a/src/app/modules/setups/organization/organization-detail/components/org-plant/plant-details/components/pc-locations/components/locations/locations.component.html b/src/app/modules/setups/organization/organization-detail/components/org-plant/plant-details/components/pc-locations/components/locations/locations.component.html
index f46a9a77d..9179b3807 100644
--- a/src/app/modules/setups/organization/organization-detail/components/org-plant/plant-details/components/pc-locations/components/locations/locations.component.html
+++ b/src/app/modules/setups/organization/organization-detail/components/org-plant/plant-details/components/pc-locations/components/locations/locations.component.html
@@ -207,4 +207,5 @@
             <th>IS Managed by sodexo ?</th>
             <th>IS Booking Enable ?</th>
+            <th>Book via FMS ?</th>
             <th>IS Pantry ?</th>
             <th>IS Food Serving ?</th>
@@ -265,4 +266,5 @@
             <td class="border-bottom">{{ data.is_manage_by_sodexo }}</td>
             <td class="border-bottom">{{ data.is_booking }}</td>
+            <td class="border-bottom">{{ data.is_fms_booking }}</td>
             <td class="border-bottom">{{ data.is_pantry }}</td>
             <td class="border-bottom">{{ data.is_food_serv }}</td>
@@ -346,5 +348,5 @@
           </tr>
           <tr *ngIf="!appGroupData?.length">
-            <td colspan="23" class="text-center text-muted py-3">No Data Found</td>
+            <td colspan="24" class="text-center text-muted py-3">No Data Found</td>
           </tr>
         </tbody>
@@ -523,4 +525,15 @@
               </div>
             </div>
+            <div class="col-md-3">
+              <div class="form-group">
+                <label for="">Book via FMS ?</label>
+                <select formControlName="is_fms_booking" class="form-control">
+                  <option [value]="item.value" *ngFor="let item of selectDropDown">
+                    {{ item.label }}
+                  </option>
+                </select>
+                <small class="text-muted">Yes = booked in FMS; hidden from Embassy booking.</small>
+              </div>
+            </div>
             <div class="col-md-3">
               <div class="form-group">
diff --git a/src/app/modules/setups/organization/organization-detail/components/org-plant/plant-details/components/pc-locations/components/locations/locations.component.ts b/src/app/modules/setups/organization/organization-detail/components/org-plant/plant-details/components/pc-locations/components/locations/locations.component.ts
index 88462dc89..ddfa64809 100644
--- a/src/app/modules/setups/organization/organization-detail/components/org-plant/plant-details/components/pc-locations/components/locations/locations.component.ts
+++ b/src/app/modules/setups/organization/organization-detail/components/org-plant/plant-details/components/pc-locations/components/locations/locations.component.ts
@@ -125,4 +125,5 @@ export class LocationsComponent implements OnInit, OnDestroy {
       is_manage_by_sodexo: ['', Validators.required],
       is_booking: ['', Validators.required],
+      is_fms_booking: ['0'],
       is_pntry: ['0', Validators.required],
       is_food_serving: ['', Validators.required],
@@ -599,4 +600,5 @@ export class LocationsComponent implements OnInit, OnDestroy {
     this.addLocation.patchValue({
       pc_id: this.pcId,
+      is_fms_booking: '0',
     });
   }
@@ -636,4 +638,5 @@ export class LocationsComponent implements OnInit, OnDestroy {
     );
     locData.append('is_booking', this.addLocation.get('is_booking')?.value);
+    locData.append('is_fms_booking', this.addLocation.get('is_fms_booking')?.value ?? '0');
     locData.append('is_pntry', this.addLocation.get('is_pntry')?.value);
     locData.append(
@@ -799,4 +802,5 @@ export class LocationsComponent implements OnInit, OnDestroy {
         is_manage_by_sodexo: data.res.is_manage_by_sodexo,
         is_booking: data.res.is_booking,
+        is_fms_booking: data.res.is_fms_booking ?? 0,
         is_pntry: data.res.is_pntry,
         is_food_serving: data.res.is_food_serving,
```
